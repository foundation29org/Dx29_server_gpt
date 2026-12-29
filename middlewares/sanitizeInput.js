'use strict'

/**
 * Quita las claves que empiezan por "$" de req.body, req.query y req.params.
 * Evita la inyeccion de operadores de MongoDB ({"email": {"$ne": null}}) cuando un campo
 * del cliente acaba dentro de un filtro. No usa sanitizeFilter global de mongoose porque
 * el codigo propio usa operadores ($in, $or...) en sus filtros.
 */
function strip (value, depth) {
	if (depth > 20 || value === null || typeof value !== 'object') return value
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) value[i] = strip(value[i], depth + 1)
		return value
	}
	for (const key of Object.keys(value)) {
		if (key.charAt(0) === '$') {
			delete value[key]
		} else {
			value[key] = strip(value[key], depth + 1)
		}
	}
	return value
}

function sanitizeInput (req, res, next) {
	if (req.body) req.body = strip(req.body, 0)
	if (req.query) strip(req.query, 0)
	if (req.params) strip(req.params, 0)
	next()
}

module.exports = sanitizeInput
module.exports.strip = strip
