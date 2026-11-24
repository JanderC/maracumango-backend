const express = require('express');
const router = express.Router();
const { listar, crear, eliminar } = require('./pedidos_espera.controller');
const { verificarToken } = require('../../middlewares/auth');
const { verificarRol } = require('../../middlewares/roles');

const cajeros = verificarRol('admin', 'vendedor');

router.get('/', verificarToken, cajeros, listar);
router.post('/', verificarToken, cajeros, crear);
router.delete('/:id', verificarToken, cajeros, eliminar);

module.exports = router;
