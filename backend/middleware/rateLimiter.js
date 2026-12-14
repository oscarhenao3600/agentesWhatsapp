// Rate limiter ligero en memoria con tope de tamaño (protege la RAM de Raspberry Pi contra floods distribuidos)
const attempts = new Map();
const MAX_ENTRIES = 5000;

// Limpieza periódica de entradas expiradas cada 5 minutos
setInterval(() => {
  const now = Date.now();
  for (const [key, record] of attempts.entries()) {
    if (now > record.resetTime) {
      attempts.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();

const getClientIp = (req) => {
  // Cuando el tráfico ingresa exclusivamente por Cloudflare Tunnel (FRONTEND_BIND_IP=127.0.0.1),
  // Cloudflare sobreescribe siempre cf-connecting-ip con la IP real del visitante.
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) {
    return cfIp.trim();
  }
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
};

const createRateLimiter = ({
  windowMs = 15 * 60 * 1000, // 15 minutos por defecto
  max = 10, // máximo de intentos por ventana
  scope = '', // prefijo opcional para compartir ventana entre rutas
  message = 'Demasiados intentos desde esta IP, por favor intenta nuevamente más tarde.'
} = {}) => {
  return (req, res, next) => {
    const clientIp = getClientIp(req);
    const key = scope ? `${scope}:${clientIp}` : `${req.baseUrl}${req.path}:${clientIp}`;
    const now = Date.now();

    let record = attempts.get(key);
    if (!record || now > record.resetTime) {
      // Proteger contra crecimiento ilimitado de RAM en Raspberry Pi
      if (attempts.size >= MAX_ENTRIES) {
        for (const [k, v] of attempts.entries()) {
          if (now > v.resetTime) attempts.delete(k);
          if (attempts.size < MAX_ENTRIES) break;
        }
        if (attempts.size >= MAX_ENTRIES) {
          const oldestKey = attempts.keys().next().value;
          if (oldestKey) attempts.delete(oldestKey);
        }
      }
      record = { count: 1, resetTime: now + windowMs };
      attempts.set(key, record);
    } else {
      record.count += 1;
    }

    const remaining = Math.max(0, max - record.count);
    res.setHeader('X-RateLimit-Limit', max);
    res.setHeader('X-RateLimit-Remaining', remaining);

    if (record.count > max) {
      const retryAfterSeconds = Math.ceil((record.resetTime - now) / 1000);
      res.setHeader('Retry-After', retryAfterSeconds);
      return res.status(429).json({ message });
    }

    next();
  };
};

module.exports = { createRateLimiter, getClientIp };
