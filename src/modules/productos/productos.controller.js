const pool = require('../../config/db');
const { eliminarImagen } = require('../../config/almacenamiento');
const { resolverCodigo } = require('../../utils/codigo.helper');
const { camposPrecioVenta, pctVigente, leerDescuento, ErrorDescuento } = require('../../utils/descuentos');

// Sanitiza valores numéricos — convierte '' o null a null
const num = (val) => {
  if (val === '' || val === null || val === undefined) return null;
  const parsed = parseFloat(val);
  return isNaN(parsed) ? null : parsed;
};

const bool = (val) => {
  if (val === 'true' || val === true) return true;
  if (val === 'false' || val === false) return false;
  return false;
};

// Límites de las columnas en BD (productos.nombre varchar(150), porcentaje_ganancia numeric(5,2), *_cop numeric(12,2))
const MAX_NOMBRE = 150;
const MAX_PORCENTAJE = 999.99;
const MAX_MONTO_COP = 9999999999.99;

// Parsea toppings_ids (array, JSON string, '' o 'null') — siempre devuelve un array, o null si el formato es inválido
const parsearToppingsIds = (val) => {
  if (val === undefined || val === null || val === '' || val === 'null') return [];
  let ids = val;
  if (!Array.isArray(ids)) {
    try {
      ids = JSON.parse(ids);
    } catch {
      return null;
    }
  }
  if (ids === null) return [];
  if (!Array.isArray(ids)) return null;
  const enteros = ids.map(t => parseInt(t, 10));
  if (enteros.some(t => isNaN(t))) return null;
  return [...new Set(enteros)];
};

// Valida los campos que tienen límites en BD; devuelve un mensaje de error o null si todo está bien
const validarCamposProducto = ({ nombre, costoCop, porcentaje, precioManualCop }) => {
  if (nombre !== undefined && nombre !== null && String(nombre).trim().length > MAX_NOMBRE) {
    return `El nombre no puede superar ${MAX_NOMBRE} caracteres`;
  }
  if (costoCop !== null && (costoCop < 0 || costoCop > MAX_MONTO_COP)) {
    return 'El costo unitario (COP) no es válido';
  }
  if (porcentaje !== null && (porcentaje < 0 || porcentaje > MAX_PORCENTAJE)) {
    return `El porcentaje de ganancia debe estar entre 0 y ${MAX_PORCENTAJE}`;
  }
  if (precioManualCop !== null && (precioManualCop < 0 || precioManualCop > MAX_MONTO_COP)) {
    return 'El precio manual (COP) no es válido';
  }
  return null;
};

// Traduce errores conocidos de PostgreSQL a respuestas 4xx con mensaje claro (el resto queda como 500)
const respuestaErrorBD = (err) => {
  switch (err.code) {
    case '22001': return { status: 400, mensaje: 'Uno de los textos enviados es demasiado largo' };
    case '22003': return { status: 400, mensaje: 'Uno de los valores numéricos está fuera de rango' };
    case '22P02': return { status: 400, mensaje: 'Uno de los valores enviados no tiene el formato correcto' };
    case '23505': return { status: 409, mensaje: 'Ya existe un producto con ese código' };
    case '23503': return { status: 400, mensaje: 'La categoría, inventario, carpeta o topping seleccionado no existe' };
    default: return { status: 500, mensaje: 'Error interno del servidor' };
  }
};

// Elimina una imagen del almacenamiento sin interrumpir el flujo si falla
const eliminarImagenGuardada = async (publicId) => {
  if (!publicId) return;
  try {
    await eliminarImagen(publicId);
  } catch (e) {
    console.warn('No se pudo eliminar imagen del almacenamiento:', e.message);
  }
};

// Calcula el precio final en COP (manual o por porcentaje de ganancia)
const calcularPrecioFinalCop = (costo_unitario_cop, porcentaje_ganancia, precio_manual_cop, usar_precio_manual) => {
  if (usar_precio_manual && precio_manual_cop) {
    return parseFloat(parseFloat(precio_manual_cop).toFixed(2));
  }
  const costo = parseFloat(costo_unitario_cop) || 0;
  const porcentaje = parseFloat(porcentaje_ganancia) || 0;
  return parseFloat((costo + (costo * porcentaje / 100)).toFixed(2));
};

// Obtiene la tasa COP activa más reciente (tasas_cambio.tasa_por_usd = cuántos COP equivalen a 1 USD)
const obtenerTasaCopActiva = async () => {
  const resultado = await pool.query(
    `SELECT * FROM tasas_cambio WHERE moneda = 'COP' ORDER BY actualizado_en DESC LIMIT 1`
  );
  return resultado.rows[0] || null;
};

// Convierte un monto en COP a USD usando la tasa indicada (COP por USD)
const copAUsd = (montoCop, tasaPorUsd) => {
  if (montoCop === null || montoCop === undefined || !tasaPorUsd) return 0;
  return parseFloat((parseFloat(montoCop) / parseFloat(tasaPorUsd)).toFixed(2));
};

const obtenerProductos = async (req, res) => {
  try {
    const resultado = await pool.query(
      `SELECT p.*,
              c.nombre AS categoria,
              i.nombre AS inventario_nombre,
              i.cantidad AS stock_inventario,
              padre.nombre AS producto_padre_nombre,
              cp.nombre AS carpeta_nombre,
              to_char(p.descuento_desde, 'YYYY-MM-DD') AS descuento_desde,
              to_char(p.descuento_hasta, 'YYYY-MM-DD') AS descuento_hasta,
              ${pctVigente('p')} AS descuento_pct_vigente,
              ROUND(
                CASE WHEN p.costo_unitario_cop > 0
                  THEN ((p.precio_final_cop - p.costo_unitario_cop) / p.costo_unitario_cop) * 100
                  ELSE 0
                END, 2
              ) AS porcentaje_ganancia_real
       FROM productos p
       LEFT JOIN categorias c ON p.categoria_id = c.id
       LEFT JOIN inventario i ON p.inventario_id = i.id
       LEFT JOIN productos padre ON p.producto_padre_id = padre.id
       LEFT JOIN carpetas_productos cp ON p.carpeta_id = cp.id
       ORDER BY p.orden ASC, p.creado_en DESC`
    );
    res.json({ productos: resultado.rows });
  } catch (err) {
    console.error('Error obteniendo productos:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

// PATCH /productos/descuento-masivo  { descuento_pct, descuento_desde, descuento_hasta } o { quitar: true }
// Programa (o quita) el mismo descuento en TODOS los productos.
const descuentoMasivo = async (req, res) => {
  try {
    let d = null;
    if (!req.body?.quitar) {
      try { d = leerDescuento(req.body); } catch (e) {
        if (e instanceof ErrorDescuento) return res.status(400).json({ mensaje: e.message });
        throw e;
      }
      if (!d) return res.status(400).json({ mensaje: 'Indica el porcentaje y el día del descuento' });
    }
    const r = await pool.query(
      `UPDATE productos SET descuento_pct = $1, descuento_desde = $2, descuento_hasta = $3`,
      [d ? d.pct : null, d ? d.desde : null, d ? d.hasta : null]
    );
    res.json({
      mensaje: d ? `Descuento de ${d.pct}% programado en ${r.rowCount} productos` : `Se quitó el descuento de ${r.rowCount} productos`,
      productos: r.rowCount
    });
  } catch (err) {
    console.error('Error en descuento masivo:', err.message);
    res.status(500).json({ mensaje: 'Error programando el descuento' });
  }
};

const obtenerProductosActivos = async (req, res) => {
  try {
    const resultado = await pool.query(
      `SELECT p.id, p.nombre, p.descripcion, ${camposPrecioVenta('p')},
              p.imagen_url, p.tiene_toppings, p.categoria_id, p.orden,
              c.nombre AS categoria,
              EXISTS(
                SELECT 1 FROM productos hijo
                WHERE hijo.producto_padre_id = p.id AND COALESCE(hijo.activo, true) = true
              ) AS tiene_variantes
       FROM productos p
       LEFT JOIN categorias c ON p.categoria_id = c.id
       WHERE COALESCE(p.activo, true) = true
         AND p.producto_padre_id IS NULL
         AND p.carpeta_id IS NULL
       ORDER BY p.orden ASC, c.nombre, p.nombre`
    );
    res.json({ productos: resultado.rows });
  } catch (err) {
    console.error('Error obteniendo productos activos:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

// Variantes (productos secundarios) de un producto principal — para el POS/Catálogo
const obtenerVariantesProducto = async (req, res) => {
  const { id } = req.params;
  try {
    const resultado = await pool.query(
      `SELECT p.id, p.nombre, p.descripcion, ${camposPrecioVenta('p')},
              p.imagen_url, p.tiene_toppings, p.categoria_id, p.orden
       FROM productos p
       WHERE p.producto_padre_id = $1 AND COALESCE(p.activo, true) = true
       ORDER BY p.orden ASC, p.nombre ASC`,
      [id]
    );
    res.json({ variantes: resultado.rows });
  } catch (err) {
    console.error('Error obteniendo variantes:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

const obtenerProducto = async (req, res) => {
  const { id } = req.params;
  try {
    const producto = await pool.query(
      `SELECT p.*,
              to_char(p.descuento_desde, 'YYYY-MM-DD') AS descuento_desde,
              to_char(p.descuento_hasta, 'YYYY-MM-DD') AS descuento_hasta,
              c.nombre AS categoria,
              i.nombre AS inventario_nombre,
              i.cantidad AS stock_inventario
       FROM productos p
       LEFT JOIN categorias c ON p.categoria_id = c.id
       LEFT JOIN inventario i ON p.inventario_id = i.id
       WHERE p.id = $1`,
      [id]
    );

    if (producto.rows.length === 0) {
      return res.status(404).json({ mensaje: 'Producto no encontrado' });
    }

    const toppings = await pool.query(
      `SELECT t.id, t.nombre, t.precio_usd, t.precio_bs, t.precio_cop
       FROM toppings t
       INNER JOIN producto_toppings pt ON t.id = pt.topping_id
       WHERE pt.producto_id = $1 AND COALESCE(t.activo, true) = true`,
      [id]
    );

    res.json({
      producto: { ...producto.rows[0], toppings: toppings.rows }
    });
  } catch (err) {
    console.error('Error obteniendo producto:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

const crearProducto = async (req, res) => {
  const {
    nombre, descripcion, categoria_id, inventario_id,
    costo_unitario_cop, porcentaje_ganancia, precio_manual_cop,
    usar_precio_manual, tiene_toppings, toppings_ids, codigo,
    producto_padre_id, carpeta_id, orden
  } = req.body;

  try {
    if (!nombre) {
      return res.status(400).json({ mensaje: 'El nombre es requerido' });
    }
    if (!costo_unitario_cop || costo_unitario_cop === '') {
      return res.status(400).json({ mensaje: 'El costo unitario (COP) es requerido' });
    }

    // Si se marca como producto secundario, validar que el padre exista y sea a su vez un producto principal
    let padreId = num(producto_padre_id);
    if (padreId) {
      const padre = await pool.query('SELECT id, producto_padre_id FROM productos WHERE id = $1', [padreId]);
      if (padre.rows.length === 0) {
        return res.status(400).json({ mensaje: 'El producto principal seleccionado no existe' });
      }
      if (padre.rows[0].producto_padre_id) {
        return res.status(400).json({ mensaje: 'Ese producto ya es secundario de otro; no se puede anidar' });
      }
    }

    // Si se asigna a una carpeta, validar que exista
    let carpetaId = num(carpeta_id);
    if (carpetaId) {
      const carpeta = await pool.query('SELECT id FROM carpetas_productos WHERE id = $1', [carpetaId]);
      if (carpeta.rows.length === 0) {
        return res.status(400).json({ mensaje: 'La carpeta seleccionada no existe' });
      }
    }

    // La tasa COP es obligatoria para poder derivar los campos en USD
    const tasaCop = await obtenerTasaCopActiva();
    if (!tasaCop) {
      return res.status(400).json({ mensaje: 'Debes cargar una tasa COP antes de crear productos' });
    }

    // Resolver código (autogenerado si viene vacío, validado si es manual)
    let codigoFinal;
    try {
      codigoFinal = await resolverCodigo({ tabla: 'productos', prefijo: 'PRD', codigoInput: codigo });
    } catch (e) {
      return res.status(e.status || 500).json({ mensaje: e.mensaje || 'Error resolviendo código' });
    }

    const usarManual = bool(usar_precio_manual);
    const tieneToppings = bool(tiene_toppings);
    const costoCopNum = num(costo_unitario_cop);
    const porcentajeNum = num(porcentaje_ganancia) || 0;
    const precioManualCopNum = num(precio_manual_cop);
    const categoriaNum = num(categoria_id);
    const inventarioNum = num(inventario_id);
    const ordenNum = orden !== undefined && orden !== '' && !isNaN(parseInt(orden)) ? parseInt(orden) : 0;

    const errorValidacion = validarCamposProducto({
      nombre, costoCop: costoCopNum, porcentaje: porcentajeNum, precioManualCop: precioManualCopNum
    });
    if (errorValidacion) {
      return res.status(400).json({ mensaje: errorValidacion });
    }
    const toppingsIds = parsearToppingsIds(toppings_ids);
    if (toppingsIds === null) {
      return res.status(400).json({ mensaje: 'El formato de los toppings no es válido' });
    }
    let descuento;
    try { descuento = leerDescuento(req.body); } catch (e) {
      if (e instanceof ErrorDescuento) return res.status(400).json({ mensaje: e.message });
      throw e;
    }

    const precio_final_cop = calcularPrecioFinalCop(costoCopNum, porcentajeNum, precioManualCopNum, usarManual);
    const tasaPorUsd = parseFloat(tasaCop.tasa_por_usd);

    // Derivados en USD (congelados con la tasa de este momento)
    const costo_unitario = copAUsd(costoCopNum, tasaPorUsd);
    const precio_manual = usarManual ? copAUsd(precioManualCopNum, tasaPorUsd) : null;
    const precio_final_usd = copAUsd(precio_final_cop, tasaPorUsd);

    // Imagen subida al almacenamiento (Supabase) — URL pública y ruta del archivo
    let imagen_url = null;
    let imagen_public_id = null;

    if (req.file) {
      imagen_url = req.file.path;         // URL pública de la imagen
      imagen_public_id = req.file.filename; // ruta dentro del bucket (para poder borrarla)
    }

    const resultado = await pool.query(
  `INSERT INTO productos
    (nombre, descripcion, categoria_id, inventario_id,
     costo_unitario_cop, porcentaje_ganancia, precio_manual_cop, usar_precio_manual,
     precio_final_cop, tasa_cambio_usada,
     costo_unitario, precio_manual, precio_final_usd, precio_usd,
     imagen_url, imagen_public_id, tiene_toppings, codigo, producto_padre_id, carpeta_id, orden,
     descuento_pct, descuento_desde, descuento_hasta)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
   RETURNING *`,
  [
    String(nombre).trim(),
    descripcion || null,
    categoriaNum,
    inventarioNum,
    costoCopNum,
    porcentajeNum,
    precioManualCopNum,
    usarManual,
    precio_final_cop,
    tasaPorUsd,
    costo_unitario,
    precio_manual,
    precio_final_usd,
    precio_final_usd,   // mismo valor para precio_usd
    imagen_url,
    imagen_public_id,
    tieneToppings,
    codigoFinal,
    padreId,
    carpetaId,
    ordenNum,
    descuento ? descuento.pct : null,
    descuento ? descuento.desde : null,
    descuento ? descuento.hasta : null
  ]
);

    const producto = resultado.rows[0];

    // Asociar toppings
    if (tieneToppings) {
      for (const topping_id of toppingsIds) {
        await pool.query(
          'INSERT INTO producto_toppings (producto_id, topping_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [producto.id, topping_id]
        );
      }
    }

    res.status(201).json({ mensaje: 'Producto creado exitosamente', producto });
  } catch (err) {
    console.error('Error creando producto:', err.message);
    const { status, mensaje } = respuestaErrorBD(err);
    res.status(status).json({ mensaje, detalle: err.message });
  }
};

const actualizarProducto = async (req, res) => {
  const { id } = req.params;
  const {
    nombre, descripcion, categoria_id, inventario_id,
    costo_unitario_cop, porcentaje_ganancia, precio_manual_cop,
    usar_precio_manual, tiene_toppings, toppings_ids, codigo,
    producto_padre_id, carpeta_id, orden
  } = req.body;

  try {
    const existe = await pool.query('SELECT * FROM productos WHERE id = $1', [id]);
    if (existe.rows.length === 0) {
      return res.status(404).json({ mensaje: 'Producto no encontrado' });
    }

    const productoActual = existe.rows[0];

    // Validar producto_padre_id si viene en la petición
    let padreId = productoActual.producto_padre_id;
    if (producto_padre_id !== undefined) {
      padreId = num(producto_padre_id);
      if (padreId) {
        if (padreId === parseInt(id)) {
          return res.status(400).json({ mensaje: 'Un producto no puede ser su propio producto principal' });
        }
        const padre = await pool.query('SELECT id, producto_padre_id FROM productos WHERE id = $1', [padreId]);
        if (padre.rows.length === 0) {
          return res.status(400).json({ mensaje: 'El producto principal seleccionado no existe' });
        }
        if (padre.rows[0].producto_padre_id) {
          return res.status(400).json({ mensaje: 'Ese producto ya es secundario de otro; no se puede anidar' });
        }
        // Si este producto ya tiene variantes propias, no puede convertirse en secundario de otro
        const tieneHijos = await pool.query('SELECT id FROM productos WHERE producto_padre_id = $1 LIMIT 1', [id]);
        if (tieneHijos.rows.length > 0) {
          return res.status(400).json({ mensaje: 'Este producto ya tiene variantes propias; no puede convertirse en secundario' });
        }
      }
    }

    // Validar carpeta_id si viene en la petición
    let carpetaId = productoActual.carpeta_id;
    if (carpeta_id !== undefined) {
      carpetaId = num(carpeta_id);
      if (carpetaId) {
        const carpeta = await pool.query('SELECT id FROM carpetas_productos WHERE id = $1', [carpetaId]);
        if (carpeta.rows.length === 0) {
          return res.status(400).json({ mensaje: 'La carpeta seleccionada no existe' });
        }
      }
    }

    // Si no mandan código, se conserva el actual (no se autogenera de nuevo al editar)
    let codigoFinal = productoActual.codigo;
    if (codigo !== undefined && String(codigo).trim() !== '' && codigo !== productoActual.codigo) {
      try {
        codigoFinal = await resolverCodigo({ tabla: 'productos', prefijo: 'PRD', codigoInput: codigo, excluirId: id });
      } catch (e) {
        return res.status(e.status || 500).json({ mensaje: e.mensaje || 'Error resolviendo código' });
      }
    }

    // La tasa COP es obligatoria para poder derivar los campos en USD
    const tasaCop = await obtenerTasaCopActiva();
    if (!tasaCop) {
      return res.status(400).json({ mensaje: 'Debes cargar una tasa COP antes de actualizar productos' });
    }
    const tasaPorUsd = parseFloat(tasaCop.tasa_por_usd);

    const usarManual = usar_precio_manual !== undefined ? bool(usar_precio_manual) : productoActual.usar_precio_manual;
    const tieneToppings = tiene_toppings !== undefined ? bool(tiene_toppings) : productoActual.tiene_toppings;

    const nombreFinal = nombre !== undefined && String(nombre).trim() !== '' ? String(nombre).trim() : productoActual.nombre;
    const costoCopNum = num(costo_unitario_cop) ?? parseFloat(productoActual.costo_unitario_cop);
    const porcentajeNum = num(porcentaje_ganancia) ?? (num(productoActual.porcentaje_ganancia) || 0);
    const precioManualCopNum = num(precio_manual_cop) ?? num(productoActual.precio_manual_cop);
    // Si el campo viene en la petición (aunque sea vacío) se respeta, para poder quitar la categoría/inventario
    const categoriaNum = categoria_id !== undefined ? num(categoria_id) : num(productoActual.categoria_id);
    const inventarioNum = inventario_id !== undefined ? num(inventario_id) : num(productoActual.inventario_id);
    const ordenNum = orden !== undefined && orden !== '' && !isNaN(parseInt(orden))
      ? parseInt(orden)
      : (productoActual.orden ?? 0);

    const errorValidacion = validarCamposProducto({
      nombre: nombreFinal, costoCop: costoCopNum, porcentaje: porcentajeNum, precioManualCop: precioManualCopNum
    });
    if (errorValidacion) {
      return res.status(400).json({ mensaje: errorValidacion });
    }
    const toppingsIds = toppings_ids !== undefined ? parsearToppingsIds(toppings_ids) : undefined;
    if (toppingsIds === null) {
      return res.status(400).json({ mensaje: 'El formato de los toppings no es válido' });
    }
    let descuento; // undefined = no se tocó, null = quitar, objeto = programar
    try { descuento = leerDescuento(req.body); } catch (e) {
      if (e instanceof ErrorDescuento) return res.status(400).json({ mensaje: e.message });
      throw e;
    }

    const precio_final_cop = calcularPrecioFinalCop(costoCopNum, porcentajeNum, precioManualCopNum, usarManual);

    // Derivados en USD (recalculados y congelados con la tasa vigente en este momento)
    const costo_unitario = copAUsd(costoCopNum, tasaPorUsd);
    const precio_manual = usarManual ? copAUsd(precioManualCopNum, tasaPorUsd) : null;
    const precio_final_usd = copAUsd(precio_final_cop, tasaPorUsd);

    // Manejar imagen (la anterior se elimina del almacenamiento solo después de guardar con éxito)
    let imagen_url = productoActual.imagen_url;
    let imagen_public_id = productoActual.imagen_public_id;

    if (req.file) {
      imagen_url = req.file.path;
      imagen_public_id = req.file.filename;
    }

    // Producto + toppings en una sola transacción: o se guarda todo o nada
    const client = await pool.connect();
    let resultado;
    try {
      await client.query('BEGIN');
      resultado = await client.query(
        `UPDATE productos SET
          nombre = $1,
          descripcion = $2,
          categoria_id = $3,
          inventario_id = $4,
          costo_unitario_cop = $5,
          porcentaje_ganancia = $6,
          precio_manual_cop = $7,
          usar_precio_manual = $8,
          precio_final_cop = $9,
          tasa_cambio_usada = $10,
          costo_unitario = $11,
          precio_manual = $12,
          precio_final_usd = $13,
          precio_usd = $14,
          imagen_url = $15,
          imagen_public_id = $16,
          tiene_toppings = $17,
          codigo = $18,
          producto_padre_id = $19,
          carpeta_id = $20,
          orden = $21
         WHERE id = $22
         RETURNING *`,
        [
          nombreFinal,
          descripcion !== undefined ? descripcion : productoActual.descripcion,
          categoriaNum,
          inventarioNum,
          costoCopNum,
          porcentajeNum,
          precioManualCopNum,
          usarManual,
          precio_final_cop,
          tasaPorUsd,
          costo_unitario,
          precio_manual,
          precio_final_usd,
          precio_final_usd,
          imagen_url,
          imagen_public_id,
          tieneToppings,
          codigoFinal,
          padreId,
          carpetaId,
          ordenNum,
          id
        ]
      );
      if (descuento !== undefined) {
        resultado = await client.query(
          `UPDATE productos SET descuento_pct = $1, descuento_desde = $2, descuento_hasta = $3 WHERE id = $4 RETURNING *`,
          [descuento ? descuento.pct : null, descuento ? descuento.desde : null, descuento ? descuento.hasta : null, id]
        );
      }

      // Actualizar toppings
      if (toppingsIds !== undefined) {
        await client.query('DELETE FROM producto_toppings WHERE producto_id = $1', [id]);
        for (const topping_id of toppingsIds) {
          await client.query(
            'INSERT INTO producto_toppings (producto_id, topping_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [id, topping_id]
          );
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    // Ya guardado: ahora sí se puede eliminar la imagen anterior
    if (req.file && productoActual.imagen_public_id && productoActual.imagen_public_id !== imagen_public_id) {
      await eliminarImagenGuardada(productoActual.imagen_public_id);
    }

    res.json({ mensaje: 'Producto actualizado exitosamente', producto: resultado.rows[0] });
  } catch (err) {
    console.error('Error actualizando producto:', err.message);
    // Si se subió una imagen nueva y no se pudo guardar el producto, no dejarla huérfana en el almacenamiento
    if (req.file) await eliminarImagenGuardada(req.file.filename);
    const { status, mensaje } = respuestaErrorBD(err);
    res.status(status).json({ mensaje, detalle: err.message });
  }
};

const toggleActivoProducto = async (req, res) => {
  const { id } = req.params;
  try {
    const resultado = await pool.query(
      'UPDATE productos SET activo = NOT COALESCE(activo, true) WHERE id = $1 RETURNING id, nombre, activo', [id]
    );
    if (resultado.rows.length === 0) {
      return res.status(404).json({ mensaje: 'Producto no encontrado' });
    }
    const estado = resultado.rows[0].activo ? 'activado' : 'desactivado';
    res.json({ mensaje: `Producto ${estado}`, producto: resultado.rows[0] });
  } catch (err) {
    console.error('Error toggling producto:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

const eliminarProducto = async (req, res) => {
  const { id } = req.params;
  try {
    const existe = await pool.query('SELECT * FROM productos WHERE id = $1', [id]);
    if (existe.rows.length === 0) {
      return res.status(404).json({ mensaje: 'Producto no encontrado' });
    }

    if (existe.rows[0].imagen_public_id) {
      try {
        await eliminarImagen(existe.rows[0].imagen_public_id);
      } catch (e) {
        console.warn('No se pudo eliminar imagen del almacenamiento:', e.message);
      }
    }

    await pool.query('DELETE FROM productos WHERE id = $1', [id]);
    res.json({ mensaje: 'Producto eliminado exitosamente' });
  } catch (err) {
    console.error('Error eliminando producto:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

// ── Receta de insumos ──────────────────────────────────────────────────────

const obtenerRecetaProducto = async (req, res) => {
  const { id } = req.params;
  try {
    const resultado = await pool.query(
      `SELECT pi.*, i.nombre AS insumo_nombre, i.cantidad AS stock_actual, i.unidad_medida AS unidad_inventario
       FROM producto_insumos pi
       JOIN inventario i ON pi.inventario_id = i.id
       WHERE pi.producto_id = $1
       ORDER BY i.nombre ASC`,
      [id]
    );
    res.json({ insumos: resultado.rows });
  } catch (err) {
    console.error('Error obteniendo receta:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

// Guarda/reemplaza la receta completa de un producto
// Body: { insumos: [{ inventario_id, cantidad_requerida, unidad, notas }] }
const guardarRecetaProducto = async (req, res) => {
  const { id } = req.params;
  const { insumos } = req.body;

  try {
    const existe = await pool.query('SELECT id FROM productos WHERE id = $1', [id]);
    if (existe.rows.length === 0) {
      return res.status(404).json({ mensaje: 'Producto no encontrado' });
    }

    if (!Array.isArray(insumos)) {
      return res.status(400).json({ mensaje: 'insumos debe ser un array' });
    }

    // Validar cada insumo
    for (const ins of insumos) {
      if (!ins.inventario_id || ins.cantidad_requerida === undefined || parseFloat(ins.cantidad_requerida) <= 0) {
        return res.status(400).json({ mensaje: 'Cada insumo requiere inventario_id y cantidad_requerida > 0' });
      }
    }

    // Reemplazar receta completa en una transacción
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM producto_insumos WHERE producto_id = $1', [id]);

      for (const ins of insumos) {
        await client.query(
          `INSERT INTO producto_insumos (producto_id, inventario_id, cantidad_requerida, unidad, notas)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (producto_id, inventario_id) DO UPDATE
             SET cantidad_requerida = EXCLUDED.cantidad_requerida,
                 unidad = EXCLUDED.unidad,
                 notas = EXCLUDED.notas`,
          [id, ins.inventario_id, parseFloat(ins.cantidad_requerida), ins.unidad || null, ins.notas || null]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    // Devolver receta actualizada
    const actualizada = await pool.query(
      `SELECT pi.*, i.nombre AS insumo_nombre, i.cantidad AS stock_actual, i.unidad_medida AS unidad_inventario
       FROM producto_insumos pi
       JOIN inventario i ON pi.inventario_id = i.id
       WHERE pi.producto_id = $1
       ORDER BY i.nombre ASC`,
      [id]
    );
    res.json({ mensaje: 'Receta guardada exitosamente', insumos: actualizada.rows });
  } catch (err) {
    console.error('Error guardando receta:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

module.exports = {
  descuentoMasivo,
  obtenerProductos,
  obtenerProductosActivos,
  obtenerVariantesProducto,
  obtenerProducto,
  crearProducto,
  actualizarProducto,
  toggleActivoProducto,
  eliminarProducto,
  obtenerRecetaProducto,
  guardarRecetaProducto
};