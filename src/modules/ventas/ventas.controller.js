const pool = require('../../config/db');
const bcrypt = require('bcryptjs');
const { precioVigente, pctVigente } = require('../../utils/descuentos');

const obtenerVentas = async (req, res) => {
  try {
    const { fecha_inicio, fecha_fin, moneda, tipo_pago } = req.query;

    let query = `
      SELECT v.*,
             u.nombre AS cajero,
             ua.nombre AS anulado_por_nombre,
             cb.nombre_banco,
             cb.titular_cuenta,
             cb.telefono AS banco_telefono,
             cb.moneda AS banco_moneda,
             cb2.nombre_banco AS nombre_banco_2
      FROM ventas v
      LEFT JOIN usuarios u ON v.usuario_id = u.id
      LEFT JOIN usuarios ua ON v.anulada_por = ua.id
      LEFT JOIN cuentas_bancarias cb ON v.cuenta_bancaria_id = cb.id
      LEFT JOIN cuentas_bancarias cb2 ON v.cuenta_bancaria_id_2 = cb2.id
      WHERE 1=1
    `;

    const params = [];
    let contador = 1;

    if (fecha_inicio) {
      query += ` AND (v.creado_en AT TIME ZONE 'UTC' AT TIME ZONE 'America/Caracas')::date >= $${contador}`;
      params.push(fecha_inicio);
      contador++;
    }

    if (fecha_fin) {
      query += ` AND (v.creado_en AT TIME ZONE 'UTC' AT TIME ZONE 'America/Caracas')::date <= $${contador}`;
      params.push(fecha_fin);
      contador++;
    }

    if (moneda) {
      query += ` AND (v.moneda_pago = $${contador} OR v.moneda_pago_2 = $${contador})`;
      params.push(moneda.toUpperCase());
      contador++;
    }

    if (tipo_pago) {
      query += ` AND (v.tipo_pago = $${contador} OR v.tipo_pago_2 = $${contador})`;
      params.push(tipo_pago);
      contador++;
    }

    query += ' ORDER BY v.creado_en DESC';

    const resultado = await pool.query(query, params);
    res.json({ ventas: resultado.rows });
  } catch (err) {
    console.error('Error obteniendo ventas:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

// Quita los campos de ganancia de un item de venta cuando quien consulta
// no es admin (el vendedor no debe ver márgenes/ganancias del negocio)
const ocultarGananciaSiNoAdmin = (item, esAdmin) => {
  if (esAdmin) return item;
  const { ganancia_usd, ganancia_cop, costo_unitario_usd, costo_unitario_cop, ...resto } = item;
  return resto;
};

const obtenerVenta = async (req, res) => {
  const { id } = req.params;
  const esAdmin = req.usuario?.rol === 'admin';

  try {
    const venta = await pool.query(
      `SELECT v.*,
              u.nombre AS cajero,
              ua.nombre AS anulado_por_nombre,
              cb.nombre_banco,
              cb.numero_cuenta,
              cb.titular_cuenta,
              cb.telefono AS banco_telefono,
              cb.moneda AS banco_moneda,
              cb2.nombre_banco AS nombre_banco_2
       FROM ventas v
       LEFT JOIN usuarios u ON v.usuario_id = u.id
       LEFT JOIN usuarios ua ON v.anulada_por = ua.id
       LEFT JOIN cuentas_bancarias cb ON v.cuenta_bancaria_id = cb.id
       LEFT JOIN cuentas_bancarias cb2 ON v.cuenta_bancaria_id_2 = cb2.id
       WHERE v.id = $1`,
      [id]
    );

    if (venta.rows.length === 0) {
      return res.status(404).json({ mensaje: 'Pedido no encontrado' });
    }

    const items = await pool.query(
      `SELECT iv.*,
              p.nombre AS producto_nombre,
              p.imagen_url AS producto_imagen
       FROM items_venta iv
       LEFT JOIN productos p ON iv.producto_id = p.id
       WHERE iv.venta_id = $1`,
      [id]
    );

    // Obtener toppings por cada item
    const itemsConToppings = await Promise.all(
      items.rows.map(async (item) => {
        const toppings = await pool.query(
          `SELECT ivt.*, t.nombre AS topping_nombre
           FROM items_venta_toppings ivt
           LEFT JOIN toppings t ON ivt.topping_id = t.id
           WHERE ivt.item_venta_id = $1`,
          [item.id]
        );
        return { ...item, toppings: toppings.rows };
      })
    );

    const itemsFiltrados = itemsConToppings.map(item => ocultarGananciaSiNoAdmin(item, esAdmin));

    res.json({
      venta: {
        ...venta.rows[0],
        items: itemsFiltrados
      }
    });
  } catch (err) {
    console.error('Error obteniendo venta:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

const crearVenta = async (req, res) => {
  const client = await pool.connect();

  try {
    const {
      moneda_pago,
      tipo_pago,
      cuenta_bancaria_id,
      tasa_cambio_usada, // tasa BS/USD, solo se usa si moneda_pago === 'BS'
      monto_recibido, // solo aplica si tipo_pago === 'efectivo' — en la moneda_pago elegida
      vuelto_moneda, // opcional: moneda en que se entregó el vuelto si no es la del pago (ej. pagó en USD, vuelto en COP)
      // Pago dividido (opcional): { ancla: 1|2, monto, moneda_2, tipo_pago_2, cuenta_bancaria_id_2 }
      // "ancla" es la parte cuyo monto escribió el cajero; la otra parte se calcula aquí.
      pago_dividido,
      notas,
      items // [{ producto_id, cantidad, toppings_ids: [] }]
    } = req.body;

    if (!moneda_pago || !tipo_pago || !items || items.length === 0) {
      return res.status(400).json({ mensaje: 'Moneda, tipo de pago e items son requeridos' });
    }

    const monedaPago = moneda_pago.toUpperCase();

    if (!['USD', 'BS', 'COP'].includes(monedaPago)) {
      return res.status(400).json({ mensaje: 'Moneda inválida. Use USD, BS o COP' });
    }

    if (!['efectivo', 'transferencia'].includes(tipo_pago)) {
      return res.status(400).json({ mensaje: 'Tipo de pago inválido. Use efectivo o transferencia' });
    }

    if (tipo_pago === 'transferencia' && !cuenta_bancaria_id) {
      return res.status(400).json({ mensaje: 'Debe seleccionar una cuenta bancaria para transferencia' });
    }

    // En pago dividido no se pide "con cuánto paga": cada parte se cobra exacta
    if (!pago_dividido && tipo_pago === 'efectivo' && (monto_recibido === undefined || monto_recibido === null || monto_recibido === '')) {
      return res.status(400).json({ mensaje: 'Debe indicar el monto recibido en efectivo' });
    }

    let moneda2 = null;
    if (pago_dividido) {
      moneda2 = String(pago_dividido.moneda_2 || '').toUpperCase();
      if (!['USD', 'BS', 'COP'].includes(moneda2)) {
        return res.status(400).json({ mensaje: 'Moneda del segundo pago inválida. Use USD, BS o COP' });
      }
      if (!['efectivo', 'transferencia'].includes(pago_dividido.tipo_pago_2)) {
        return res.status(400).json({ mensaje: 'Tipo del segundo pago inválido. Use efectivo o transferencia' });
      }
      if (moneda2 === monedaPago && pago_dividido.tipo_pago_2 === tipo_pago) {
        return res.status(400).json({ mensaje: 'Los dos pagos deben ser distintos en moneda o en forma de pago' });
      }
      if (pago_dividido.tipo_pago_2 === 'transferencia' && !pago_dividido.cuenta_bancaria_id_2) {
        return res.status(400).json({ mensaje: 'Debe seleccionar la cuenta bancaria del segundo pago' });
      }
      if (!(parseFloat(pago_dividido.monto) > 0)) {
        return res.status(400).json({ mensaje: 'Indique el monto de uno de los dos pagos' });
      }
    }

    const monedaVuelto = vuelto_moneda ? String(vuelto_moneda).toUpperCase() : null;
    if (monedaVuelto && !['USD', 'BS', 'COP'].includes(monedaVuelto)) {
      return res.status(400).json({ mensaje: 'Moneda del vuelto inválida. Use USD, BS o COP' });
    }
    // El vuelto en otra moneda solo aplica a un pago en efectivo de una sola parte
    const vueltoCruzado = monedaVuelto && monedaVuelto !== monedaPago && !pago_dividido && tipo_pago === 'efectivo';

    const usaBs = monedaPago === 'BS' || moneda2 === 'BS' || (vueltoCruzado && monedaVuelto === 'BS');
    if (usaBs && !(parseFloat(tasa_cambio_usada) > 0)) {
      return res.status(400).json({ mensaje: 'Debe proporcionar la tasa de cambio (BS/USD) para pagos en BS' });
    }

    // Tasa COP activa — siempre se necesita porque precio_final_cop es la fuente de verdad
    const tasaCopRow = await client.query(
      `SELECT * FROM tasas_cambio WHERE moneda = 'COP' ORDER BY actualizado_en DESC LIMIT 1`
    );
    if (tasaCopRow.rows.length === 0) {
      return res.status(400).json({ mensaje: 'No hay tasa COP registrada. Cárgala en Tasas de cambio antes de vender' });
    }
    const tasaCopPorUsd = parseFloat(tasaCopRow.rows[0].tasa_por_usd);

    await client.query('BEGIN');

    let total_cop = 0;
    const itemsProcesados = [];

    // Procesar cada item
    for (const item of items) {
      const { producto_id, cantidad, toppings_ids } = item;

      if (!producto_id || !cantidad || cantidad <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ mensaje: 'Cada item debe tener producto_id y cantidad válida' });
      }

      // Obtener producto — precio_final_cop es la fuente de verdad real
      const producto = await client.query(
        `SELECT p.id, p.nombre, p.precio_final_cop AS precio_normal_cop, ${precioVigente('p')} AS precio_final_cop,
                ${pctVigente('p')} AS descuento_pct, p.costo_unitario_cop
           FROM productos p WHERE p.id = $1 AND COALESCE(p.activo, true) = true`,
        [producto_id]
      );

      if (producto.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ mensaje: `Producto ${producto_id} no encontrado o inactivo` });
      }

      const prod = producto.rows[0];
      // Precio de hoy: si el producto tiene un descuento programado para hoy ya viene aplicado
      let precio_unitario_cop = parseFloat(prod.precio_final_cop);
      const precio_normal_cop = parseFloat(prod.precio_normal_cop);
      const descuento_pct = prod.descuento_pct !== null ? parseFloat(prod.descuento_pct) : null;
      let costo_unitario_cop = parseFloat(prod.costo_unitario_cop);

      // Sumar toppings al precio (toppings ya tienen precio_cop propio)
      let toppings_procesados = [];
      if (toppings_ids && toppings_ids.length > 0) {
        for (const topping_id of toppings_ids) {
          const topping = await client.query(
            'SELECT id, nombre, precio_cop FROM toppings WHERE id = $1 AND COALESCE(activo, true) = true',
            [topping_id]
          );
          if (topping.rows.length > 0) {
            const precioToppingCop = parseFloat(topping.rows[0].precio_cop) || 0;
            precio_unitario_cop += precioToppingCop;
            toppings_procesados.push({
              topping_id,
              precio_cop: precioToppingCop,
              precio_usd: parseFloat((precioToppingCop / tasaCopPorUsd).toFixed(2))
            });
          }
        }
      }

      const subtotal_cop = parseFloat((precio_unitario_cop * cantidad).toFixed(2));
      const ganancia_cop = parseFloat(((precio_unitario_cop - costo_unitario_cop) * cantidad).toFixed(2));
      total_cop += subtotal_cop;

      // Derivados en USD (para mantener las columnas _usd existentes en items_venta)
      const precio_unitario_usd = parseFloat((precio_unitario_cop / tasaCopPorUsd).toFixed(2));
      const costo_unitario_usd = parseFloat((costo_unitario_cop / tasaCopPorUsd).toFixed(2));
      const subtotal_usd = parseFloat((subtotal_cop / tasaCopPorUsd).toFixed(2));
      const ganancia_usd = parseFloat((ganancia_cop / tasaCopPorUsd).toFixed(2));

      itemsProcesados.push({
        producto_id,
        cantidad,
        precio_unitario_usd,
        costo_unitario_usd,
        subtotal_usd,
        ganancia_usd,
        precio_unitario_cop,
        costo_unitario_cop,
        subtotal_cop,
        ganancia_cop,
        precio_normal_cop,
        descuento_pct,
        toppings: toppings_procesados
      });
    }

    total_cop = parseFloat(total_cop.toFixed(2));
    const total_usd = parseFloat((total_cop / tasaCopPorUsd).toFixed(2));

    // Calcular total en la moneda de pago elegida
    let total_pagado;
    if (monedaPago === 'COP') {
      total_pagado = total_cop;
    } else if (monedaPago === 'USD') {
      total_pagado = total_usd;
    } else { // BS — se cruza vía USD con la tasa BS/USD vigente
      // Se parte de total_cop (no de total_usd ya redondeado) para no arrastrar el
      // redondeo de USD multiplicado por la tasa BS; así coincide con lo que ve el cajero.
      total_pagado = parseFloat(((total_cop / tasaCopPorUsd) * parseFloat(tasa_cambio_usada)).toFixed(2));
    }

    // Pago dividido: la parte que escribió el cajero (ancla) se respeta tal cual y la
    // otra parte es lo que falta para completar total_cop, convertido a su moneda.
    let pago2 = null;
    if (pago_dividido) {
      const tasaBs = parseFloat(tasa_cambio_usada);
      const aCop = (monto, m) => (m === 'COP' ? monto : m === 'USD' ? monto * tasaCopPorUsd : (monto / tasaBs) * tasaCopPorUsd);
      const deCop = (cop, m) => (m === 'COP' ? cop : m === 'USD' ? cop / tasaCopPorUsd : (cop / tasaCopPorUsd) * tasaBs);
      const r2 = (n) => parseFloat(n.toFixed(2));

      const ancla = Number(pago_dividido.ancla) === 2 ? 2 : 1;
      const montoAncla = r2(parseFloat(pago_dividido.monto));
      const monedaAncla = ancla === 1 ? monedaPago : moneda2;
      const monedaOtra = ancla === 1 ? moneda2 : monedaPago;
      const copAncla = aCop(montoAncla, monedaAncla);
      const montoOtra = r2(deCop(total_cop - copAncla, monedaOtra));

      if (!(montoOtra > 0)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          mensaje: `El monto ingresado (${montoAncla} ${monedaAncla}) cubre todo el pedido. Quita el pago dividido o baja el monto`
        });
      }

      const copParte2 = r2(ancla === 1 ? total_cop - copAncla : copAncla);
      total_pagado = ancla === 1 ? montoAncla : montoOtra;
      pago2 = {
        moneda: moneda2,
        tipo: pago_dividido.tipo_pago_2,
        monto: ancla === 1 ? montoOtra : montoAncla,
        cop: copParte2,
        cuenta: pago_dividido.tipo_pago_2 === 'transferencia' ? pago_dividido.cuenta_bancaria_id_2 : null
      };
    }

    // Validar y calcular el vuelto (solo aplica a pagos en efectivo de una sola parte)
    let montoRecibidoNum = null;
    let vuelto = null;
    if (!pago_dividido && tipo_pago === 'efectivo') {
      montoRecibidoNum = parseFloat(monto_recibido);
      if (isNaN(montoRecibidoNum) || montoRecibidoNum < 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ mensaje: 'El monto recibido no es válido' });
      }
      // Tolerancia mínima por redondeos de punto flotante
      if (montoRecibidoNum < total_pagado - 0.01) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          mensaje: `El monto recibido (${montoRecibidoNum}) es insuficiente. Total a cobrar: ${total_pagado} ${monedaPago}`
        });
      }
      vuelto = parseFloat((montoRecibidoNum - total_pagado).toFixed(2));
    }

    // Vuelto entregado en otra moneda: se convierte vía USD con las tasas de la venta.
    // En pesos se redondea al peso entero.
    let vueltoMonedaFinal = null;
    let vueltoEntregado = null;
    if (vueltoCruzado && vuelto > 0) {
      const porUsd = { USD: 1, COP: tasaCopPorUsd, BS: parseFloat(tasa_cambio_usada) };
      const convertido = (vuelto / porUsd[monedaPago]) * porUsd[monedaVuelto];
      vueltoEntregado = monedaVuelto === 'COP' ? Math.round(convertido) : parseFloat(convertido.toFixed(2));
      if (vueltoEntregado > 0) vueltoMonedaFinal = monedaVuelto;
      else vueltoEntregado = null;
    }

    // Insertar venta
    const ventaResult = await client.query(
      `INSERT INTO ventas
        (usuario_id, total_usd, total_cop, total_pagado, moneda_pago, tipo_pago, cuenta_bancaria_id, tasa_cambio_usada, monto_recibido, vuelto, notas,
         moneda_pago_2, tipo_pago_2, total_pagado_2, total_cop_2, cuenta_bancaria_id_2, vuelto_moneda, vuelto_entregado)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING *`,
      [
        req.usuario.id,
        total_usd,
        total_cop,
        total_pagado,
        monedaPago,
        tipo_pago,
        cuenta_bancaria_id || null,
        usaBs ? tasa_cambio_usada : tasaCopPorUsd,
        montoRecibidoNum,
        vuelto,
        notas || null,
        pago2?.moneda ?? null,
        pago2?.tipo ?? null,
        pago2?.monto ?? null,
        pago2?.cop ?? null,
        pago2?.cuenta ?? null,
        vueltoMonedaFinal,
        vueltoEntregado
      ]
    );

    const venta = ventaResult.rows[0];

    // Insertar items y sus toppings
    for (const item of itemsProcesados) {
      const itemResult = await client.query(
        `INSERT INTO items_venta
          (venta_id, producto_id, cantidad,
           precio_unitario_usd, costo_unitario_usd, subtotal_usd, ganancia_usd,
           precio_unitario_cop, costo_unitario_cop, subtotal_cop, ganancia_cop, precio_normal_cop, descuento_pct)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id`,
        [
          venta.id,
          item.producto_id,
          item.cantidad,
          item.precio_unitario_usd,
          item.costo_unitario_usd,
          item.subtotal_usd,
          item.ganancia_usd,
          item.precio_unitario_cop,
          item.costo_unitario_cop,
          item.subtotal_cop,
          item.ganancia_cop,
          item.precio_normal_cop,
          item.descuento_pct
        ]
      );

      const item_venta_id = itemResult.rows[0].id;

      for (const topping of item.toppings) {
        await client.query(
          `INSERT INTO items_venta_toppings (item_venta_id, topping_id, precio_usd, precio_cop)
           VALUES ($1, $2, $3, $4)`,
          [item_venta_id, topping.topping_id, topping.precio_usd, topping.precio_cop]
        );
      }
    }

    await client.query('COMMIT');

    // ── Descuento de inventario (fuera del commit principal para no bloquear la venta) ──
    // Se procesa en una transacción separada; si falla no revierte la venta.
    // Stock negativo se permite pero genera alerta en stock_alertas.
    try {
      const clientInv = await pool.connect();
      try {
        await clientInv.query('BEGIN');

        for (const item of itemsProcesados) {
          // Receta del producto
          const recetaProducto = await clientInv.query(
            `SELECT pi.*, i.nombre AS insumo_nombre
             FROM producto_insumos pi
             JOIN inventario i ON pi.inventario_id = i.id
             WHERE pi.producto_id = $1`,
            [item.producto_id]
          );

          for (const ins of recetaProducto.rows) {
            const totalDescontar = parseFloat(ins.cantidad_requerida) * item.cantidad;
            const stockRes = await clientInv.query(
              `UPDATE inventario SET cantidad = cantidad - $1 WHERE id = $2 RETURNING cantidad, nombre`,
              [totalDescontar, ins.inventario_id]
            );
            const stockResultante = parseFloat(stockRes.rows[0].cantidad);
            if (stockResultante < 0) {
              await clientInv.query(
                `INSERT INTO stock_alertas (venta_id, inventario_id, inventario_nombre, cantidad_descontada, stock_resultante, mensaje)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                  venta.id, ins.inventario_id, stockRes.rows[0].nombre,
                  totalDescontar, stockResultante,
                  `Stock insuficiente al vender producto #${item.producto_id} × ${item.cantidad}. Stock resultante: ${stockResultante}`
                ]
              );
            }
          }

          // Receta de cada topping del item
          for (const topping of item.toppings) {
            const recetaTopping = await clientInv.query(
              `SELECT ti.*, i.nombre AS insumo_nombre
               FROM topping_insumos ti
               JOIN inventario i ON ti.inventario_id = i.id
               WHERE ti.topping_id = $1`,
              [topping.topping_id]
            );

            for (const ins of recetaTopping.rows) {
              const totalDescontar = parseFloat(ins.cantidad_requerida) * item.cantidad;
              const stockRes = await clientInv.query(
                `UPDATE inventario SET cantidad = cantidad - $1 WHERE id = $2 RETURNING cantidad, nombre`,
                [totalDescontar, ins.inventario_id]
              );
              const stockResultante = parseFloat(stockRes.rows[0].cantidad);
              if (stockResultante < 0) {
                await clientInv.query(
                  `INSERT INTO stock_alertas (venta_id, inventario_id, inventario_nombre, cantidad_descontada, stock_resultante, mensaje)
                   VALUES ($1, $2, $3, $4, $5, $6)`,
                  [
                    venta.id, ins.inventario_id, stockRes.rows[0].nombre,
                    totalDescontar, stockResultante,
                    `Stock insuficiente al descontar topping #${topping.topping_id} × ${item.cantidad}. Stock resultante: ${stockResultante}`
                  ]
                );
              }
            }
          }
        }

        await clientInv.query('COMMIT');
      } catch (eInv) {
        await clientInv.query('ROLLBACK');
        console.error('Error descontando inventario (venta registrada igual):', eInv.message);
      } finally {
        clientInv.release();
      }
    } catch (ePool) {
      console.error('No se pudo conectar para descontar inventario:', ePool.message);
    }

    // Retornar pedido completo (se oculta la ganancia si quien vende no es admin)
    const esAdminCreador = req.usuario?.rol === 'admin';
    const ventaCompleta = await obtenerVentaCompleta(venta.id);
    ventaCompleta.items = ventaCompleta.items.map(item => ocultarGananciaSiNoAdmin(item, esAdminCreador));

    res.status(201).json({
      mensaje: 'Pedido registrado exitosamente',
      venta: ventaCompleta
    });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error creando venta:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  } finally {
    client.release();
  }
};

// Helper interno para obtener venta completa después de crear
const obtenerVentaCompleta = async (venta_id) => {
  const venta = await pool.query(
    `SELECT v.*,
            u.nombre AS cajero,
            cb.nombre_banco,
            cb.numero_cuenta,
            cb.titular_cuenta,
            cb.telefono AS banco_telefono,
            cb.moneda AS banco_moneda,
            cb2.nombre_banco AS nombre_banco_2
     FROM ventas v
     LEFT JOIN usuarios u ON v.usuario_id = u.id
     LEFT JOIN cuentas_bancarias cb ON v.cuenta_bancaria_id = cb.id
     LEFT JOIN cuentas_bancarias cb2 ON v.cuenta_bancaria_id_2 = cb2.id
     WHERE v.id = $1`,
    [venta_id]
  );

  const items = await pool.query(
    `SELECT iv.*, p.nombre AS producto_nombre, p.imagen_url AS producto_imagen
     FROM items_venta iv
     LEFT JOIN productos p ON iv.producto_id = p.id
     WHERE iv.venta_id = $1`,
    [venta_id]
  );

  const itemsConToppings = await Promise.all(
    items.rows.map(async (item) => {
      const toppings = await pool.query(
        `SELECT ivt.*, t.nombre AS topping_nombre
         FROM items_venta_toppings ivt
         LEFT JOIN toppings t ON ivt.topping_id = t.id
         WHERE ivt.item_venta_id = $1`,
        [item.id]
      );
      return { ...item, toppings: toppings.rows };
    })
  );

  return { ...venta.rows[0], items: itemsConToppings };
};

const anularVenta = async (req, res) => {
  const { id } = req.params;
  const { motivo, contrasena } = req.body;

  try {
    if (!motivo || !motivo.trim()) {
      return res.status(400).json({ mensaje: 'Debes indicar el motivo de la anulación' });
    }
    if (!contrasena) {
      return res.status(400).json({ mensaje: 'Debes confirmar con tu contraseña para anular' });
    }

    // Verificar la contraseña del admin logueado (reautenticación, no solo el token)
    const usuarioRes = await pool.query('SELECT contrasena FROM usuarios WHERE id = $1', [req.usuario.id]);
    if (usuarioRes.rows.length === 0) {
      return res.status(401).json({ mensaje: 'Usuario no encontrado' });
    }
    const contrasenaValida = await bcrypt.compare(contrasena, usuarioRes.rows[0].contrasena);
    if (!contrasenaValida) {
      return res.status(401).json({ mensaje: 'Contraseña incorrecta. El pedido no fue anulado' });
    }

    const existe = await pool.query('SELECT * FROM ventas WHERE id = $1', [id]);
    if (existe.rows.length === 0) {
      return res.status(404).json({ mensaje: 'Pedido no encontrado' });
    }
    if (existe.rows[0].anulada) {
      return res.status(400).json({ mensaje: 'Este pedido ya había sido anulado anteriormente' });
    }

    const resultado = await pool.query(
      `UPDATE ventas SET
        anulada = true,
        motivo_anulacion = $1,
        anulada_en = NOW(),
        anulada_por = $2
       WHERE id = $3
       RETURNING *`,
      [motivo.trim(), req.usuario.id, id]
    );

    res.json({
      mensaje: 'Pedido anulado exitosamente',
      venta: resultado.rows[0]
    });
  } catch (err) {
    console.error('Error anulando venta:', err.message);
    res.status(500).json({ mensaje: 'Error interno del servidor' });
  }
};

module.exports = {
  obtenerVentas,
  obtenerVenta,
  crearVenta,
  anularVenta
};