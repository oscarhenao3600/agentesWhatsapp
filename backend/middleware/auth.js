const jwt = require('jsonwebtoken');
const User = require('../models/User');

const WEAK_JWT_SECRETS = new Set([
  'tu_secreto_super_seguro_123',
  'tu_secreto_super_seguro_aqui',
  'secret',
  'jwt_secret',
  'changeme'
]);

const getJwtSecret = () => {
  const secret = (process.env.JWT_SECRET || '').trim();
  const isProd = process.env.NODE_ENV === 'production';

  if (!secret || secret.length < 32 || WEAK_JWT_SECRETS.has(secret)) {
    if (isProd) {
      throw new Error('SEGURIDAD CRÍTICA: JWT_SECRET no configurado o inseguro (debe tener mínimo 32 caracteres aleatorios en producción).');
    }
    if (!global.__warnedWeakJwt) {
      global.__warnedWeakJwt = true;
      console.warn('⚠️ [SEGURIDAD] JWT_SECRET es débil o usa un valor por defecto. Genera uno seguro (>=32 chars) antes de pasar a producción.');
    }
    return secret || 'dev_only_ephemeral_jwt_secret_change_in_prod';
  }
  return secret;
};

const protect = async (req, res, next) => {
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    try {
      // Obtener token
      token = req.headers.authorization.split(' ')[1];

      // Verificar token
      const secret = getJwtSecret();
      const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });

      // Obtener usuario del token
      req.user = await User.findById(decoded.id).select('-password');
      if (!req.user) {
        return res.status(401).json({ message: 'No autorizado, usuario no existe' });
      }
      if (req.user.active === false) {
        return res.status(403).json({ message: 'Tu cuenta ha sido desactivada por el administrador' });
      }
      // Invalidar tokens emitidos antes de un cambio de contraseña o cierre forzado
      if (typeof decoded.tv === 'number' && (req.user.tokenVersion || 0) !== decoded.tv) {
        return res.status(401).json({ message: 'Sesión expirada por cambio de credenciales. Inicia sesión nuevamente.' });
      }

      return next();
    } catch (error) {
      console.warn('[Auth] Token inválido o expirado:', error.message);
      return res.status(401).json({ message: 'No autorizado, token fallido' });
    }
  }

  return res.status(401).json({ message: 'No autorizado, no hay token' });
};


// Middleware para autorizar roles específicos
const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({
        message: 'No estás autorizado para acceder a esta ruta'
      });
    }
    next();
  };
};

module.exports = { protect, authorize, getJwtSecret };
