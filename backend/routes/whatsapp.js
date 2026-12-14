const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const { handleIncomingMessage } = require('../controllers/whatsappController');
const { createRateLimiter } = require('../middleware/rateLimiter');
const Branch = require('../models/Branch');

const webhookVerifyLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  scope: 'meta-webhook-get',
  message: 'Demasiadas solicitudes de verificación de webhook.'
});

const webhookPostLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  scope: 'meta-webhook-post',
  message: 'Límite de peticiones del webhook excedido.'
});

const safeTimingEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

// Middleware: Verificación criptográfica HMAC-SHA256 oficial de Meta (X-Hub-Signature-256)
const verifyMetaSignature = (req, res, next) => {
  const appSecret = (process.env.META_APP_SECRET || process.env.WHATSAPP_APP_SECRET || '').trim();
  const isProd = process.env.NODE_ENV === 'production';

  if (!appSecret) {
    if (isProd) {
      console.error('🛑 [MetaWebhook] Petición POST rechazada: falta META_APP_SECRET en .env para validar la firma X-Hub-Signature-256.');
      return res.status(503).json({ message: 'Webhook de Meta no habilitado (falta META_APP_SECRET).' });
    }
    console.warn('⚠️ [MetaWebhook] META_APP_SECRET no configurado en desarrollo; omitiendo validación de firma.');
    return next();
  }

  const signatureHeader = req.headers['x-hub-signature-256'];
  if (!signatureHeader || typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=') || !req.rawBody) {
    console.warn('🛑 [MetaWebhook] Firma X-Hub-Signature-256 ausente o malformada.');
    return res.sendStatus(401);
  }

  const expectedSignature = 'sha256=' + crypto
    .createHmac('sha256', appSecret)
    .update(req.rawBody)
    .digest('hex');

  if (!safeTimingEqual(signatureHeader, expectedSignature)) {
    console.warn('🛑 [MetaWebhook] Firma X-Hub-Signature-256 inválida. Posible intento de suplantación.');
    return res.sendStatus(401);
  }

  return next();
};

// @desc    Verificación del Webhook (Meta requiere esto al configurar)
// @route   GET /api/whatsapp/webhook
router.get('/webhook', webhookVerifyLimiter, async (req, res) => {
  try {
    const mode = req.query['hub.mode'] || req.query['hub_mode'];
    const token = typeof (req.query['hub.verify_token'] || req.query['hub_verify_token']) === 'string'
      ? (req.query['hub.verify_token'] || req.query['hub_verify_token']).trim()
      : '';
    const challenge = req.query['hub.challenge'] || req.query['hub_challenge'];

    if (mode === 'subscribe' && token.length >= 8) {
      const envVerifyToken = (process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
      const envMatches = envVerifyToken.length >= 8 && safeTimingEqual(token, envVerifyToken);

      let branchMatches = false;
      if (!envMatches) {
        const branch = await Branch.findOne({ whatsappVerifyToken: token }).select('_id');
        branchMatches = Boolean(branch);
      }

      if (envMatches || branchMatches) {
        console.log('✅ [MetaWebhook] Webhook verificado exitosamente.');
        return res.type('text/plain').status(200).send(String(challenge ?? ''));
      }
      console.warn('🛑 [MetaWebhook] Intento fallido de verificación de webhook (token inválido).');
      return res.sendStatus(403);
    }

    if (mode || token) {
      return res.sendStatus(403);
    }
    return res.status(400).type('text/plain').send('Faltan parametros hub.mode o hub.verify_token');
  } catch (error) {
    console.error('Error en GET /webhook:', error.message);
    return res.sendStatus(500);
  }
});

// Caché en memoria acotada para deduplicación de mensajes de Meta (TTL de 10 minutos, máx 5000 IDs)
const processedMessageIds = new Map();
const MAX_PROCESSED_IDS = 5000;
setInterval(() => {
  const now = Date.now();
  for (const [id, time] of processedMessageIds.entries()) {
    if (now - time > 10 * 60 * 1000) {
      processedMessageIds.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

// @desc    Recepción de mensajes de WhatsApp (Meta Cloud API)
// @route   POST /api/whatsapp/webhook
router.post('/webhook', webhookPostLimiter, verifyMetaSignature, async (req, res) => {
  try {
    const body = req.body;

    if (body && body.object === 'whatsapp_business_account') {
      // Responder 200 OK de inmediato a Meta para evitar reintentos por latencia
      res.sendStatus(200);

      if (
        body.entry &&
        body.entry[0]?.changes &&
        body.entry[0].changes[0]?.value?.messages &&
        body.entry[0].changes[0].value.messages[0]
      ) {
        const value = body.entry[0].changes[0].value;
        const message = value.messages[0];
        
        const from = typeof message.from === 'string' ? message.from : '';
        const messageType = message.type || 'text';
        const messageId = typeof message.id === 'string' ? message.id : '';
        const phoneNumberId = value.metadata?.phone_number_id;

        if (!from || !phoneNumberId) return;

        const hasMedia = messageType !== 'text';
        let text = message.text?.body || '';
        if (hasMedia && !text && message[messageType]) {
          text = message[messageType]?.caption || '';
        }

        // 1. Evitar procesamiento doble si Meta reintentó el webhook
        if (messageId && processedMessageIds.has(messageId)) {
          return;
        }
        if (messageId) {
          if (processedMessageIds.size >= MAX_PROCESSED_IDS) {
            const oldest = processedMessageIds.keys().next().value;
            if (oldest) processedMessageIds.delete(oldest);
          }
          processedMessageIds.set(messageId, Date.now());
        }

        const cleanFrom = from.startsWith('whatsapp:') ? from.replace('whatsapp:', '') : from;

        let contactName = '';
        if (value.contacts && value.contacts[0] && value.contacts[0].profile) {
          contactName = value.contacts[0].profile.name || '';
        }

        if (text || hasMedia) {
          handleIncomingMessage({
            from: cleanFrom,
            phoneNumberId,
            messageText: String(text).slice(0, 4000),
            messageId,
            contactName: String(contactName).slice(0, 120),
            gateway: 'meta',
            hasMedia,
            mediaType: hasMedia ? messageType : null
          }).catch(err => console.error('Error procesando mensaje Meta asíncrono:', err.message));
        }
      }
    } else {
      res.sendStatus(404);
    }
  } catch (error) {
    console.error('Error en Webhook POST:', error.message);
    if (!res.headersSent) {
      res.sendStatus(500);
    }
  }
});

module.exports = router;
