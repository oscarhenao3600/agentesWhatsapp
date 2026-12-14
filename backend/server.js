const path = require('path');
// Carga variables de entorno: primero desde la raíz (.env) y luego desde ./backend/.env
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const connectDB = require('./config/db');
const { ensureAdminUser } = require('./seedAdmin');
const { getJwtSecret } = require('./middleware/auth');
const { createRateLimiter } = require('./middleware/rateLimiter');

// Validar secretos críticos al arrancar (en producción aborta si JWT_SECRET o ENCRYPTION_KEY son débiles)
try {
  getJwtSecret();
  const encKey = (process.env.ENCRYPTION_KEY || '').trim();
  const weakEncKeys = new Set(['default_secret_key_32_bytes_long', 'clave_secreta_de_32_caracteres_min']);
  if (process.env.NODE_ENV === 'production' && (!encKey || encKey.length < 32 || weakEncKeys.has(encKey))) {
    throw new Error('SEGURIDAD CRÍTICA: ENCRYPTION_KEY no configurado o inseguro (debe tener mínimo 32 caracteres aleatorios en producción).');
  }
} catch (secErr) {
  console.error(`❌ ${secErr.message}`);
  process.exit(1);
}

// Conectar a la base de datos, garantizar usuario administrador y restaurar sesiones activas
connectDB().then(async () => {
  try {
    await ensureAdminUser();
  } catch (err) {
    console.error('⚠️ Error verificando usuario administrador inicial:', err.message);
  }
  try {
    const { cleanupKnowledgeSourcesBase64 } = require('./controllers/branchController');
    await cleanupKnowledgeSourcesBase64();
  } catch (err) {
    console.warn('⚠️ Error en mantenimiento inicial de base de datos:', err.message);
  }
  const { autoReconnectBaileysBranches } = require('./services/baileysService');
  setTimeout(() => {
    autoReconnectBaileysBranches();
  }, 2000);
});

const app = express();

// Confiar en el proxy inverso (Nginx / Cloudflare Tunnel) para obtener la IP real en rate-limiting
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.get('/ping', (req, res) => res.send('pong'));

// Middlewares de Seguridad
app.use(helmet()); // Cabeceras de seguridad

// CORS estricto: solo permitir orígenes explícitamente autorizados
const defaultOrigins = process.env.NODE_ENV === 'production'
  ? ['https://agenteswa.win']
  : ['https://agenteswa.win', 'http://localhost:5173', 'http://localhost:8090', 'http://127.0.0.1:8090'];
const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
const effectiveOrigins = allowedOrigins.length > 0 ? allowedOrigins : defaultOrigins;

app.use(cors({
  origin: (origin, callback) => {
    // Permitir peticiones sin header Origin (ej. Meta webhooks, curl/healthchecks del servidor, same-origin vía Nginx)
    if (!origin) return callback(null, true);
    if (effectiveOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origen CORS no autorizado'));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Límite de cuerpo JSON ampliado (12MB) ÚNICAMENTE para subida de documentos de conocimiento
app.use('/api/branch/:id/upload', express.json({ limit: '12mb' }));

// Límite global conservador (1MB) para proteger la RAM de la Raspberry Pi contra ataques DoS/OOM
// Se preserva req.rawBody para validar la firma criptográfica HMAC-SHA256 de Meta Cloud API
app.use(express.json({
  limit: '1mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(mongoSanitize({ replaceWith: '_' })); // Prevenir inyección NoSQL

// Rate limiter global para la API (protección adicional sobre Cloudflare WAF)
const globalApiLimiter = createRateLimiter({
  windowMs: 60 * 1000, // 1 minuto
  max: 120,
  scope: 'api-global',
  message: 'Demasiadas peticiones desde esta IP. Intenta nuevamente en un minuto.'
});
app.use('/api', globalApiLimiter);

// Rutas
app.use('/api/auth', require('./routes/auth'));
app.use('/api/business', require('./routes/business'));
app.use('/api/branch', require('./routes/branch'));
app.use('/api/order', require('./routes/order'));
app.use('/api/whatsapp', require('./routes/whatsapp'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/chat', require('./routes/chat'));
app.use('/api/gateway', require('./routes/gateway'));

// Manejador global de errores (evita filtrar stack traces o detalles internos al cliente)
app.use((err, req, res, next) => {
  if (err && err.message === 'Origen CORS no autorizado') {
    return res.status(403).json({ message: 'Origen no permitido' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ message: 'El contenido enviado excede el tamaño máximo permitido' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ message: 'Formato JSON inválido' });
  }
  console.error('❌ Error no controlado en Express:', err?.message || err);
  if (!res.headersSent) {
    res.status(500).json({ message: 'Error interno del servidor' });
  }
});

const PORT = process.env.PORT || 4050;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor ejecutándose en modo ${process.env.NODE_ENV} en el puerto ${PORT}`);
});
