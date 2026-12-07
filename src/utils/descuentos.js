/* Descuentos programados por producto.
   productos.precio_final_cop es SIEMPRE el precio normal. Si hoy (hora de
   Venezuela) está entre descuento_desde y descuento_hasta, el precio que se
   muestra y se cobra es el normal menos descuento_pct, redondeado al peso. */

const HOY_LOCAL = `(NOW() AT TIME ZONE 'America/Caracas')::date`;

// % vigente hoy (NULL si no hay descuento hoy)
const pctVigente = (a = 'p') =>
  `(CASE WHEN ${a}.descuento_pct > 0 AND ${HOY_LOCAL} BETWEEN ${a}.descuento_desde AND ${a}.descuento_hasta
         THEN ${a}.descuento_pct END)`;

// Precio de hoy en COP
const precioVigente = (a = 'p') =>
  `(CASE WHEN ${pctVigente(a)} IS NOT NULL
         THEN ROUND(${a}.precio_final_cop * (100 - ${a}.descuento_pct) / 100)
         ELSE ${a}.precio_final_cop END)`;

// Campos de precio para el punto de venta y el menú: precio_final_cop ya trae
// el descuento de hoy; precio_normal_cop y descuento_pct_vigente permiten mostrar el tachado.
const camposPrecioVenta = (a = 'p') => `
  ${precioVigente(a)} AS precio_final_cop,
  (CASE WHEN ${pctVigente(a)} IS NOT NULL
        THEN ROUND(${a}.precio_final_usd * (100 - ${a}.descuento_pct) / 100, 2)
        ELSE ${a}.precio_final_usd END) AS precio_final_usd,
  ${a}.precio_final_cop AS precio_normal_cop,
  ${pctVigente(a)} AS descuento_pct_vigente`;

const esFecha = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));

class ErrorDescuento extends Error {}

/* Lee el descuento de un formulario. Devuelve:
   undefined → no vino nada (no tocar lo guardado)
   null      → quitar el descuento
   { pct, desde, hasta } → descuento válido
   Lanza ErrorDescuento con un mensaje claro si los datos no sirven. */
const leerDescuento = (body) => {
  const { descuento_pct, descuento_desde, descuento_hasta } = body || {};
  if (descuento_pct === undefined && descuento_desde === undefined && descuento_hasta === undefined) return undefined;
  const vacio = (v) => v === null || v === undefined || String(v).trim() === '' || String(v) === 'null';
  if (vacio(descuento_pct) && vacio(descuento_desde) && vacio(descuento_hasta)) return null;
  const pct = parseFloat(String(descuento_pct).replace(',', '.'));
  if (!(pct > 0 && pct < 100)) throw new ErrorDescuento('El descuento debe ser un porcentaje mayor que 0 y menor que 100');
  const desde = String(descuento_desde || '').trim();
  const hasta = String(descuento_hasta || '').trim() || desde;
  if (!esFecha(desde) || !esFecha(hasta)) throw new ErrorDescuento('Indica el día (o los días) del descuento');
  if (desde > hasta) throw new ErrorDescuento('La fecha final del descuento no puede ser antes de la inicial');
  return { pct: Math.round(pct * 100) / 100, desde, hasta };
};

module.exports = { HOY_LOCAL, pctVigente, precioVigente, camposPrecioVenta, leerDescuento, ErrorDescuento, esFecha };
