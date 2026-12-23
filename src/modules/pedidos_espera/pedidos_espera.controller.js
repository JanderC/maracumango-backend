const pool = require('../../config/db');

/* Pedidos en espera: carritos guardados para cobrarlos después.
   No son ventas: no tocan caja, inventario ni reportes. */

const iso = (col) => `to_char(${col}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const SELECT = `
  SELECT p.id, p.referencia, p.items, p.notas, p.total_cop::float AS total_cop,
         ${iso('p.creado_en')} AS creado_en, u.nombre AS creado_por
    FROM pedidos_espera p LEFT JOIN usuarios u ON u.id = p.creado_por`;

// GET /pedidos-espera
const listar = async (req, res) => {
  try {
    const r = await pool.query(`${SELECT} ORDER BY p.creado_en`);
    res.json({ pedidos: r.rows });
  } catch (err) {
    console.error('Error listando pedidos en espera:', err);
    res.status(500).json({ mensaje: 'Error cargando los pedidos en espera' });
  }
};

// POST /pedidos-espera  { referencia, items: [...], notas, total_cop }
const crear = async (req, res) => {
  try {
    const referencia = String(req.body.referencia || '').trim().slice(0, 80);
    const { items, notas } = req.body;
    if (!referencia) return res.status(400).json({ mensaje: 'Escribe un nombre o seña para reconocer el pedido' });
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ mensaje: 'El pedido está vacío' });
    if (items.some(i => !i || !i.id || !(Number(i.cantidad) > 0))) return res.status(400).json({ mensaje: 'El pedido tiene productos inválidos' });
    const caja = await pool.query(`SELECT 1 FROM caja_sesiones WHERE estado = 'abierta'`);
    if (!caja.rows.length) return res.status(400).json({ codigo: 'CAJA_CERRADA', mensaje: 'La caja está cerrada. Abre la caja antes de tomar pedidos' });
    const total = Number(req.body.total_cop);
    const n = await pool.query(
      `INSERT INTO pedidos_espera (referencia, items, notas, total_cop, creado_por) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [referencia, JSON.stringify(items), String(notas || '').trim() || null, total > 0 ? total : 0, req.usuario.id]
    );
    const r = await pool.query(`${SELECT} WHERE p.id = $1`, [n.rows[0].id]);
    res.status(201).json({ mensaje: 'Pedido en espera', pedido: r.rows[0] });
  } catch (err) {
    console.error('Error guardando pedido en espera:', err);
    res.status(500).json({ mensaje: 'Error guardando el pedido en espera' });
  }
};

// DELETE /pedidos-espera/:id — al retomarlo en el carrito o al descartarlo
const eliminar = async (req, res) => {
  try {
    const r = await pool.query(`DELETE FROM pedidos_espera WHERE id = $1 RETURNING id`, [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ mensaje: 'Ese pedido ya no está en espera (quizás otro equipo lo retomó)' });
    res.json({ mensaje: 'Pedido quitado de la espera' });
  } catch (err) {
    console.error('Error eliminando pedido en espera:', err);
    res.status(500).json({ mensaje: 'Error quitando el pedido de la espera' });
  }
};

module.exports = { listar, crear, eliminar };
