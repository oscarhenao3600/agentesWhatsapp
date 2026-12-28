const fs = require('fs');
const path = require('path');
const { generateDynamicResponse } = require('../services/aiService');
const { sendTextMessage, markAsRead } = require('../services/metaService');
const Branch = require('../models/Branch');
const Business = require('../models/Business');
const BranchAIConfig = require('../models/BranchAIConfig');
const Conversation = require('../models/Conversation');
const Order = require('../models/Order');

/**
 * Normaliza un número telefónico removiendo caracteres no numéricos
 */
const normalizePhone = (phone) => {
  if (!phone) return '';
  return phone.toString().replace(/[^0-9]/g, '');
};

/**
 * Normaliza texto para comparaciones insensibles a mayúsculas, tildes y espacios
 */
const normalizeText = (text) => {
  if (!text) return '';
  return text.toString()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
};

/**
 * Compara dos números de teléfono teniendo en cuenta posibles prefijos de país (ej: +57 o 57)
 * Requiere al menos 7 dígitos en ambos números para evitar falsos positivos por endsWith.
 */
const isPhoneMatch = (phoneA, phoneB) => {
  const a = normalizePhone(phoneA);
  const b = normalizePhone(phoneB);
  if (!a || !b || a.length < 7 || b.length < 7) return false;
  return a === b || a.endsWith(b) || b.endsWith(a);
};

/**
 * Detecta si un mensaje entrante está escrito en inglés (incluyendo mensajes desde la web en inglés)
 */
const detectEnglishMessage = (text = '') => {
  const raw = String(text || '').trim();
  if (!raw) return false;
  const norm = normalizeText(raw);

  // Indicadores directos de plantilla web o frases inequívocas en inglés
  if (/\[\s*(?:direct\s+web\s+(?:reservation|booking)|web\s+reservation)\b/i.test(norm)) return true;
  if (/\b(?:i would like|i just generated|i just submitted|looking forward to|reservation code|booking code|check-in|check-out|availability and stays|how much is|do you have availability)\b/i.test(norm)) {
    // Asegurar que no sea una plantilla en español que solo tiene "(Check-in)" o "(Check-out)"
    const hasSpanishTemplateMarkers = /\b(?:hola|codigo de reserva|llegada|salida|noches|cantidad de personas|valor total estimado|quedo atento|muchas gracias|disponibilidad|estad[ií]as)\b/i.test(norm);
    if (!hasSpanishTemplateMarkers) return true;
  }

  const englishSignals = (norm.match(/\b(hello|hi|good morning|good afternoon|good evening|please|thank you|thanks|would like|availability|reservation|booking|nights|guests|suite|price|rates|stay|information|english)\b/g) || []).length;
  const spanishSignals = (norm.match(/\b(hola|buenos|buenas|por favor|gracias|disponibilidad|reserva|reservacion|noches|personas|precio|tarifa|estadia|informacion|quisiera|quiero|tienen|cabana)\b/g) || []).length;

  return englishSignals >= 2 && englishSignals > spanishSignals;
};

/**
 * Parsea mensajes estructurados de reserva directa generados desde la página web propia del hotel
 * Ejemplo: "[RESERVA WEB DIRECTA · LA FONT] ... *Código de reserva:* LF-8K4P2M ..."
 * Soporta tanto formato en español como en inglés.
 */
const parseDirectWebReservationMessage = (text = '') => {
  const raw = String(text || '');
  if (!raw.trim()) return null;

  const hasWebHeader = /\[\s*(?:RESERVA\s+WEB\s+DIRECTA|DIRECT\s+WEB\s+(?:RESERVATION|BOOKING)|WEB\s+RESERVATION)[^\]]*\]/i.test(raw);
  const hasCodeLine = /\*?\s*(?:C[oó]digo\s+de\s+reserva|Reservation\s+code|Booking\s+code)\s*:?\*?\s*([A-Z0-9-]{4,24})/i.test(raw);
  const hasCheckInLine = /\*?\s*(?:Llegada\s*\(Check-in\)|Check-in|Arrival(?:\s*\(Check-in\))?)\s*:?\*?/i.test(raw);
  const hasCheckOutLine = /\*?\s*(?:Salida\s*\(Check-out\)|Check-out|Departure(?:\s*\(Check-out\))?)\s*:?\*?/i.test(raw);

  if (!hasWebHeader && !(hasCodeLine && hasCheckInLine && hasCheckOutLine)) {
    return null;
  }

  const extractField = (regex) => {
    const m = raw.match(regex);
    return m && m[1] ? m[1].replace(/^\*+|\*+$/g, '').trim() : '';
  };

  const code = extractField(/\*?\s*(?:C[oó]digo\s+de\s+reserva|Reservation\s+code|Booking\s+code)\s*:?\*?\s*([^\n\r]+)/i);
  const suiteRaw = extractField(/\*?\s*(?:Suite|Caba[ñn]a|Room|Accommodation)\s*:?\*?\s*([^\n\r]+)/i);
  const checkInRaw = extractField(/\*?\s*(?:Llegada\s*\(Check-in\)|Check-in|Arrival(?:\s*\(Check-in\))?)\s*:?\*?\s*([^\n\r]+)/i);
  const checkOutRaw = extractField(/\*?\s*(?:Salida\s*\(Check-out\)|Check-out|Departure(?:\s*\(Check-out\))?)\s*:?\*?\s*([^\n\r]+)/i);
  const nightsRaw = extractField(/\*?\s*(?:Noches|Nights)\s*:?\*?\s*(\d+)/i);
  const guestsRaw = extractField(/\*?\s*(?:Cantidad\s+de\s+personas|Hu[eé]spedes|Guests|Number\s+of\s+guests)\s*:?\*?\s*(\d+)/i);
  const totalRaw = extractField(/\*?\s*(?:Valor\s+total\s+estimado|Estimated\s+total(?:\s+value)?|Total)\s*:?\*?\s*([^\n\r]+)/i);
  const customerName = extractField(/\*?\s*(?:Nombre|Name|Guest\s+name)\s*:?\*?\s*([^\n\r]+)/i);
  const contactPhone = extractField(/\*?\s*(?:N[uú]mero\s+de\s+contacto|Tel[eé]fono|Contact\s+number|Phone)\s*:?\*?\s*([^\n\r]+)/i);
  const email = extractField(/\*?\s*(?:Correo(?:\s+electr[oó]nico)?|Email)\s*:?\*?\s*([^\n\r]+)/i);

  // Extraer bloque de experiencias adicionales si existe
  let experiences = '';
  const expMatch = raw.match(/\*?\s*(?:Experiencias\s+adicionales|Additional\s+experiences)\s*:?\*?\s*([\s\S]*?)(?=\n\s*\*?\s*(?:Valor\s+total|Estimated\s+total|Total|Nombre|Name)\b|$)/i);
  if (expMatch && expMatch[1]) {
    experiences = expMatch[1].replace(/\s+/g, ' ').trim();
  }

  const extractYmd = (str) => {
    const m = String(str || '').match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    return m ? m[1] : '';
  };

  const checkInYmd = extractYmd(checkInRaw);
  const checkOutYmd = extractYmd(checkOutRaw);
  const totalDigits = String(totalRaw || '').replace(/[^0-9]/g, '');
  const estimatedTotal = totalDigits ? Number(totalDigits) : 0;

  let suiteNormalized = suiteRaw;
  if (/\bnoire\b/i.test(suiteRaw)) suiteNormalized = 'Suite Noire';
  else if (/\bblanc\b/i.test(suiteRaw)) suiteNormalized = 'Suite Blanc';

  return {
    isDirectWeb: true,
    code,
    suite: suiteNormalized,
    checkInRaw,
    checkOutRaw,
    checkInYmd,
    checkOutYmd,
    nights: nightsRaw ? Number(nightsRaw) : 1,
    guestsCount: guestsRaw ? Number(guestsRaw) : 2,
    experiences,
    estimatedTotal,
    customerName,
    contactPhone,
    email,
    isEnglish: detectEnglishMessage(raw)
  };
};

// Control anti-spam por remitente de WhatsApp (protege cuota de IA y evita baneo en Baileys)
const senderRateMap = new Map();
const adminAlertRateMap = new Map();
const SENDER_WINDOW_MS = 60 * 1000;
const SENDER_MAX_MSGS = 18;
const ADMIN_ALERT_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_ALERT_MAX_PER_CHAT = 3;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of senderRateMap.entries()) {
    if (now > v.resetTime) senderRateMap.delete(k);
  }
  for (const [k, v] of adminAlertRateMap.entries()) {
    if (now > v.resetTime) adminAlertRateMap.delete(k);
  }
}, 5 * 60 * 1000).unref();

const checkWindowLimit = (map, key, max, windowMs, maxMapEntries = 3000) => {
  const now = Date.now();
  let rec = map.get(key);
  if (!rec || now > rec.resetTime) {
    if (map.size >= maxMapEntries) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
    rec = { count: 1, resetTime: now + windowMs };
    map.set(key, rec);
    return true;
  }
  rec.count += 1;
  return rec.count <= max;
};

/**
 * Valida si el remitente coincide con el identificador, usuario o teléfono configurado para la prueba
 */
const isAuthorizedTester = (authorizedTarget, { cleanFrom, extraPhone, lid, rawSender, contactName }) => {
  if (!authorizedTarget || !authorizedTarget.trim()) return false;
  
  const targetRaw = authorizedTarget.trim();
  const targetNormText = normalizeText(targetRaw);
  const targetDigits = normalizePhone(targetRaw);

  // 1. Coincidencia por Nombre de Contacto / Usuario de WhatsApp (ej: "Oscar Henao", "Oscar", "oscar")
  if (contactName) {
    const cNorm = normalizeText(contactName);
    if (cNorm && targetNormText) {
      if (cNorm === targetNormText || cNorm.includes(targetNormText) || targetNormText.includes(cNorm)) {
        return true;
      }
    }
  }

  // 2. Coincidencia por LID de WhatsApp (ej: 100055625281586)
  if (lid && targetDigits) {
    const lidDigits = normalizePhone(lid);
    if (lidDigits && (lidDigits === targetDigits || lidDigits.includes(targetDigits) || targetDigits.includes(lidDigits))) {
      return true;
    }
  }

  // 3. Coincidencia por Número Telefónico (ej: 3113414361, +573113414361, etc.)
  const phoneCandidates = [cleanFrom, extraPhone, rawSender].filter(Boolean);
  for (const cand of phoneCandidates) {
    const candDigits = normalizePhone(cand);
    if (candDigits && targetDigits) {
      if (candDigits === targetDigits || candDigits.endsWith(targetDigits) || targetDigits.endsWith(candDigits)) {
        return true;
      }
    }
    if (cand && normalizeText(cand) === targetNormText) {
      return true;
    }
  }

  return false;
};

const DEFAULT_ADMIN_ALERT_PHONE = '573113414361';

/**
 * Asegura que un número móvil colombiano de 10 dígitos tenga el prefijo de país 57 para envío por WhatsApp
 */
const ensureCountryCode = (phone) => {
  const digits = normalizePhone(phone);
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('3')) {
    return `57${digits}`;
  }
  return digits;
};

/**
 * Obtiene el número de WhatsApp del administrador de la sucursal
 */
const getBranchAdminPhone = (branch, aiConfig) => {
  const candidate =
    (aiConfig?.branchAdminPhone && aiConfig.branchAdminPhone.trim()) ||
    (branch?.phone && branch.phone.trim()) ||
    process.env.ADMIN_ALERT_PHONE ||
    DEFAULT_ADMIN_ALERT_PHONE;
  return ensureCountryCode(candidate);
};

/**
 * Envía un mensaje saliente de WhatsApp a cualquier número destino usando la pasarela activa de la sucursal
 */
const sendOutboundWhatsAppMessage = async (branch, targetPhone, text) => {
  const formattedTarget = ensureCountryCode(targetPhone);
  if (!formattedTarget || !text) return false;

  try {
    // 1. Intentar envío por Baileys (motor principal)
    const baileysService = require('../services/baileysService');
    const sentViaBaileys = await baileysService.sendDirectMessage(branch?._id, formattedTarget, text);
    if (sentViaBaileys) return true;

    // 2. Respaldo: intentar envío por WhatsApp Web si estuviera activo
    const whatsappWebService = require('../services/whatsappWebService');
    const sentViaWweb = await whatsappWebService.sendDirectMessage(branch?._id, formattedTarget, text);
    if (sentViaWweb) return true;

    // 3. Respaldo: intentar envío por Meta Cloud API si la sucursal tiene credenciales
    if (branch?.whatsappNumberId && branch?.accessToken) {
      await sendTextMessage(branch.whatsappNumberId, branch.accessToken, formattedTarget, text);
      return true;
    }
  } catch (err) {
    console.error(`[OutboundWhatsApp] Error enviando mensaje a ${formattedTarget}:`, err.message);
  }
  return false;
};

/**
 * Calcula la fecha/hora hasta la cual se pausará el bot tras confirmarse una reserva de hotel (hasta el Check-Out)
 */
const computeHotelCheckOutPauseDate = (checkInRaw, checkOutRaw) => {
  const now = new Date();
  let checkInDate = checkInRaw ? new Date(checkInRaw) : now;
  if (isNaN(checkInDate.getTime())) checkInDate = now;

  if (checkOutRaw) {
    const rawStr = String(checkOutRaw).trim();
    // Si viene solo fecha YYYY-MM-DD, fijar las 14:00 (2:00 PM hora Colombia = 19:00 UTC) del día de Check-Out
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawStr)) {
      const parsedEnd = new Date(`${rawStr}T19:00:00.000Z`);
      if (!isNaN(parsedEnd.getTime()) && parsedEnd > now) {
        return parsedEnd;
      }
    }
    const parsedCustom = new Date(rawStr);
    if (!isNaN(parsedCustom.getTime()) && parsedCustom > now) {
      return parsedCustom;
    }
  }

  // Fallback si la fecha de check-out no es futura: 24 horas después del check-in o del momento actual
  const baseTime = Math.max(checkInDate.getTime(), now.getTime());
  return new Date(baseTime + 24 * 60 * 60 * 1000);
};

/**
 * Detecta si un mensaje entrante es una respuesta del administrador de la sucursal con el #ID de conversación
 */
const parseAdminReplyCommand = (messageText, quotedText = '', isFromBranchAdmin = false) => {
  const text = (messageText || '').trim();
  if (!text) return null;

  // Caso 1: El administrador responde deslizando/citando el mensaje de alerta de WhatsApp que contiene #ID
  if (quotedText) {
    const quotedIdMatch =
      quotedText.match(/ID\s*(?:Conversaci[oó]n|Chat)?\s*:\*?\s*#([A-F0-9]{4,24})/i) ||
      quotedText.match(/#([A-F0-9]{4,24})\b/i);
    if (quotedIdMatch && quotedIdMatch[1]) {
      // Si el texto también empieza con #ID, limpiarlo para no enviarlo duplicado al cliente
      const cleanedAnswer = text.replace(/^(?:id\s*[:#-]?\s*)?#?[a-fA-F0-9]{4,24}[\s:.,-]+/i, '').trim() || text;
      return {
        shortId: quotedIdMatch[1].toUpperCase(),
        answer: cleanedAnswer
      };
    }
  }

  // Caso 2: El administrador reenvía el bloque de alerta completo y escribe la respuesta al final o al inicio
  const forwardedBlockMatch = text.match(/ID\s*(?:Conversaci[oó]n|Chat)?\s*:\*?\s*#([A-F0-9]{4,24})/i);
  if (forwardedBlockMatch && forwardedBlockMatch[1]) {
    const shortId = forwardedBlockMatch[1].toUpperCase();
    // Intentar extraer lo que escribió después de la última línea de instrucción o después del bloque
    const parts = text.split(/#[A-F0-9]{4,24}\s*Tu respuesta aqu[ií]/i);
    if (parts.length > 1 && parts[1].trim()) {
      return { shortId, answer: parts[1].trim() };
    }
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    const nonTemplateLines = lines.filter(l =>
      !l.startsWith('❓') &&
      !l.startsWith('🆔') &&
      !l.startsWith('👤') &&
      !l.startsWith('💬') &&
      !l.startsWith('✍️') &&
      !l.startsWith('📲') &&
      !/^#[A-F0-9]{4,24}\s+Tu respuesta aqu/i.test(l)
    );
    if (nonTemplateLines.length > 0) {
      const joined = nonTemplateLines.join('\n').replace(new RegExp(`^#?${shortId}[\\s:.,-]+`, 'i'), '').trim();
      if (joined) {
        return { shortId, answer: joined };
      }
    }
  }

  // Caso 3: Mensaje directo que inicia con #ID <respuesta> (ej: "#A4F2 Sí claro, tenemos disponibilidad...")
  const explicitHashMatch = text.match(/^(?:id\s*[:#-]?\s*)?#([a-fA-F0-9]{4,24})[\s:.,-]+([\s\S]+)$/i);
  if (explicitHashMatch) {
    return {
      shortId: explicitHashMatch[1].toUpperCase(),
      answer: explicitHashMatch[2].trim()
    };
  }

  // Caso 4: Si proviene del número del administrador de la sucursal y escribe el ID sin '#' (ej: "A4F2 Sí claro...")
  if (isFromBranchAdmin) {
    const implicitIdMatch = text.match(/^(?:id\s*[:#-]?\s*)?([a-fA-F0-9]{4})[\s:.,-]+([\s\S]+)$/i);
    if (implicitIdMatch) {
      return {
        shortId: implicitIdMatch[1].toUpperCase(),
        answer: implicitIdMatch[2].trim()
      };
    }
  }

  return null;
};

/**
 * Clasifica el error técnico de IA o del sistema en un motivo claro para el administrador
 */
const diagnoseFailureReason = (error) => {
  const rawMsg = error?.message || String(error || 'Error desconocido');
  const lower = rawMsg.toLowerCase();

  if (
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('insufficient_quota') ||
    lower.includes('billing')
  ) {
    return {
      category: '🛑 Cuota o Tokens Agotados (Límite 429)',
      explanation: 'Se alcanzó el límite de peticiones por minuto/día o se agotaron los tokens/saldo de la API Key configurada.',
      rawDetail: rawMsg
    };
  }

  if (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('incorrect api key') ||
    lower.includes('no hay api key') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('unauthorized') ||
    lower.includes('permission_denied')
  ) {
    return {
      category: '🔑 Problema de API Key / Credenciales (400/401/403)',
      explanation: 'La API Key configurada es inválida, expiró, no tiene permisos o no corresponde al proveedor (en Google Gemini debe iniciar con "AIza...").',
      rawDetail: rawMsg
    };
  }

  if (
    lower.includes('503') ||
    lower.includes('502') ||
    lower.includes('500') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('high demand') ||
    lower.includes('fetch failed') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound')
  ) {
    return {
      category: '🌐 Servicio de IA Caído o Saturado (503 / Red)',
      explanation: 'Los servidores del proveedor de IA presentan alta demanda temporal o hubo un corte de conexión a internet.',
      rawDetail: rawMsg
    };
  }

  if (lower.includes('404') || lower.includes('not found') || lower.includes('is not supported')) {
    return {
      category: '🤖 Modelo de IA No Disponible (404)',
      explanation: 'El modelo de IA seleccionado no está disponible o fue retirado en la API del proveedor.',
      rawDetail: rawMsg
    };
  }

  if (lower.includes('safety') || lower.includes('blocked') || lower.includes('recitation')) {
    return {
      category: '🛡️ Respuesta Bloqueada por Filtro de Seguridad',
      explanation: 'El proveedor de IA bloqueó la respuesta por políticas de seguridad de contenido.',
      rawDetail: rawMsg
    };
  }

  return {
    category: '⚙️ Error Técnico Interno',
    explanation: 'Ocurrió una excepción técnica inesperada al procesar o responder el mensaje (no es por falta de contexto del prompt).',
    rawDetail: rawMsg
  };
};

/**
 * Envía una notificación detallada por WhatsApp al administrador (573113414361) indicando el motivo exacto de la falla
 */
const notifyAdminFailure = async ({ branch, aiConfig, cleanFrom, contactName, messageText, error }) => {
  try {
    const adminPhone = (process.env.ADMIN_ALERT_PHONE || DEFAULT_ADMIN_ALERT_PHONE).replace(/[^0-9]/g, '');
    if (!adminPhone) return;

    const diagnosis = diagnoseFailureReason(error);
    const provider = aiConfig?.aiProvider || 'gemini';
    const model = aiConfig?.aiModel || 'gemini-flash-lite-latest';
    const usingBranchKey = Boolean(aiConfig?.apiKey && aiConfig.apiKey.trim());
    const branchName = branch?.name || 'Sucursal desconocida';
    const businessName = branch?.business?.name ? ` (${branch.business.name})` : '';
    const timestamp = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });

    const alertMessage = [
      `🚨 *ALERTA TÉCNICA - AGENTE WHATSAPP*`,
      ``,
      `🏢 *Sucursal:* ${branchName}${businessName}`,
      `👤 *Cliente afectado:* ${contactName || 'Sin nombre'} (${cleanFrom})`,
      `💬 *Mensaje del cliente:* "${messageText || '[Multimedia]'}"`,
      ``,
      `🔍 *Motivo de la falla:* ${diagnosis.category}`,
      `💡 *Diagnóstico:* ${diagnosis.explanation}`,
      `🧠 *Proveedor / Modelo:* ${provider} / ${model} (${usingBranchKey ? 'API Key de Sucursal' : 'API Key Global .env'})`,
      `🛠️ *Detalle técnico:* ${diagnosis.rawDetail.substring(0, 350)}`,
      `🕒 *Hora:* ${timestamp}`
    ].join('\n');

    // 1. Intentar envío por Baileys (motor principal)
    const baileysService = require('../services/baileysService');
    const sentViaBaileys = await baileysService.sendDirectMessage(branch?._id, adminPhone, alertMessage);
    if (sentViaBaileys) return;

    // 2. Respaldo: intentar envío por WhatsApp Web si estuviera activo
    const whatsappWebService = require('../services/whatsappWebService');
    const sentViaWweb = await whatsappWebService.sendDirectMessage(branch?._id, adminPhone, alertMessage);
    if (sentViaWweb) return;

    // 3. Respaldo: intentar envío por Meta Cloud API si la sucursal tiene credenciales
    if (branch?.whatsappNumberId && branch?.accessToken) {
      await sendTextMessage(branch.whatsappNumberId, branch.accessToken, adminPhone, alertMessage);
      console.log(`[MetaAPI] 🚨 Alerta técnica enviada al administrador (${adminPhone}).`);
    }
  } catch (notifyErr) {
    console.error('[AdminAlert] Error enviando notificación de falla al administrador:', notifyErr.message);
  }
};

/**
 * Procesa un mensaje entrante tanto de WhatsApp Web (vía whatsapp-web.js) como de Meta Cloud API.
 * 
 * Soporta dos firmas:
 * 1. Objeto: handleIncomingMessage({ from, branchId, messageText, messageId, contactName, gateway, replyCallback })
 * 2. Posicional (Meta Webhook): handleIncomingMessage(from, phoneNumberId, messageText, messageId, contactName)
 */
const handleIncomingMessage = async (arg1, arg2, arg3, arg4, arg5 = '', arg6 = null) => {
  let from, branchId, phoneNumberId, messageText, messageId, contactName, gateway, replyCallback, sendDocumentCallback, mediaType, hasMedia;
  let extraPhone = '';
  let lid = '';
  let rawSender = '';
  let quotedText = '';

  if (typeof arg1 === 'object' && arg1 !== null) {
    from = arg1.from;
    extraPhone = arg1.resolvedPhone || '';
    lid = arg1.lid || '';
    rawSender = arg1.rawSender || '';
    branchId = arg1.branchId;
    phoneNumberId = arg1.phoneNumberId;
    messageText = (arg1.messageText || '').trim();
    messageId = arg1.messageId;
    contactName = arg1.contactName || '';
    gateway = arg1.gateway || 'baileys';
    replyCallback = arg1.replyCallback;
    sendDocumentCallback = arg1.sendDocumentCallback;
    hasMedia = Boolean(arg1.hasMedia);
    mediaType = arg1.mediaType || null;
    quotedText = arg1.quotedText || '';
  } else {
    from = arg1;
    phoneNumberId = arg2;
    messageText = (arg3 || '').trim();
    messageId = arg4;
    contactName = arg5 || '';
    gateway = 'meta';
    mediaType = arg6 || null;
    hasMedia = Boolean(mediaType);
  }

  let cleanFrom = '';
  let branch = null;
  let aiConfig = null;

  try {
    // Si no hay media y el texto está vacío, ignorar mensaje
    if (!hasMedia && !messageText) return;

    // Normalizar el identificador del remitente
    cleanFrom = from ? from.toString() : '';
    if (cleanFrom.startsWith('whatsapp:')) cleanFrom = cleanFrom.replace('whatsapp:', '');
    cleanFrom = cleanFrom.replace(/@c\.us|@s\.whatsapp\.net|@lid/g, '').split(':')[0];
    
    // Si tenemos el teléfono real resuelto y cleanFrom parece un LID (>= 14 dígitos), usar el teléfono real
    if (extraPhone && cleanFrom.length >= 14) {
      cleanFrom = extraPhone;
    }
    const cleanDigits = normalizePhone(cleanFrom);

    // 1. Obtener la sucursal (por branchId directo o por whatsappNumberId de Meta)
    if (branchId) {
      branch = await Branch.findById(branchId).populate('business');
    } else if (phoneNumberId) {
      branch = await Branch.findOne({ whatsappNumberId: phoneNumberId }).populate('business');
    }

    if (!branch) {
      console.error(`Sucursal no encontrada para procesar mensaje (branchId: ${branchId}, phoneNumberId: ${phoneNumberId})`);
      return;
    }

    // 2. Obtener la configuración de IA de la sucursal
    aiConfig = await BranchAIConfig.findOne({ branch: branch._id });

    // 2.5. INTERCEPTOR DE RESPUESTAS DEL ADMINISTRADOR DE LA SUCURSAL (#ID <respuesta>)
    // SEGURIDAD CRÍTICA: Solo aceptar comandos de retransmisión #ID si el remitente es
    // estrictamente el número configurado como administrador de la sucursal.
    const branchAdminPhone = getBranchAdminPhone(branch, aiConfig);
    const isFromBranchAdmin = Boolean(
      branchAdminPhone &&
      (isPhoneMatch(cleanFrom, branchAdminPhone) ||
       (extraPhone && isPhoneMatch(extraPhone, branchAdminPhone)))
    );

    const adminReplyCmd = isFromBranchAdmin
      ? parseAdminReplyCommand(messageText, quotedText, true)
      : null;
    if (isFromBranchAdmin && adminReplyCmd && adminReplyCmd.shortId && adminReplyCmd.answer) {
      const targetCode = adminReplyCmd.shortId.toUpperCase();
      let targetConversation = await Conversation.findOne({
        branch: branch._id,
        shortId: targetCode
      });

      // Respaldo para conversaciones previas que aún no tenían shortId guardado
      if (!targetConversation) {
        const branchConvs = await Conversation.find({ branch: branch._id }).sort({ lastInteraction: -1 });
        targetConversation = branchConvs.find(c =>
          (c.shortId && c.shortId.toUpperCase() === targetCode) ||
          c._id.toString().toUpperCase().endsWith(targetCode)
        );
        if (targetConversation && !targetConversation.shortId) {
          targetConversation.shortId = targetConversation._id.toString().slice(-4).toUpperCase();
        }
      }

      if (targetConversation) {
        const answerToDeliver = adminReplyCmd.answer;

        // Enviar la respuesta tal cual la escribió el administrador al chat del cliente
        const delivered = await sendOutboundWhatsAppMessage(branch, targetConversation.customerNumber, answerToDeliver);

        // Registrar la respuesta en el historial de la conversación del cliente como 'assistant'
        // para que la IA mantenga el contexto completo y continúe la conversación de forma natural
        targetConversation.messages.push({
          role: 'assistant',
          content: answerToDeliver,
          timestamp: new Date()
        });
        targetConversation.lastInteraction = new Date();

        if (Array.isArray(targetConversation.pendingAdminQueries) && targetConversation.pendingAdminQueries.length > 0) {
          const pendingIdx = [...targetConversation.pendingAdminQueries].reverse().findIndex(q => !q.answeredAt);
          if (pendingIdx !== -1) {
            const realIdx = targetConversation.pendingAdminQueries.length - 1 - pendingIdx;
            targetConversation.pendingAdminQueries[realIdx].answeredAt = new Date();
            targetConversation.pendingAdminQueries[realIdx].answer = answerToDeliver;
          }
        }

        await targetConversation.save();

        const confirmText = delivered
          ? `✅ Respuesta enviada al cliente *${targetConversation.customerName || targetConversation.customerNumber}* (Chat #${targetConversation.shortId}). El bot continuará la conversación de forma natural.`
          : `⚠️ Se guardó tu respuesta en el Chat #${targetConversation.shortId}, pero hubo un inconveniente entregándola por WhatsApp a ${targetConversation.customerNumber}.`;

        if ((gateway === 'whatsapp_web' || gateway === 'baileys') && typeof replyCallback === 'function') {
          await replyCallback(confirmText);
        } else {
          await sendOutboundWhatsAppMessage(branch, cleanFrom, confirmText);
        }

        console.log(`[AdminRelay] 💬 Respuesta del administrador entregada al Chat #${targetConversation.shortId} (${targetConversation.customerNumber}): "${answerToDeliver}"`);
        return answerToDeliver;
      }
    }

    // 2.8. Limitar longitud de mensaje y frecuencia por remitente (anti-spam / anti-drenaje de cuota IA)
    if (messageText && messageText.length > 4000) {
      messageText = messageText.slice(0, 4000);
    }
    if (!isFromBranchAdmin) {
      const senderRateKey = `${branch._id}:${cleanFrom}`;
      if (!checkWindowLimit(senderRateMap, senderRateKey, SENDER_MAX_MSGS, SENDER_WINDOW_MS)) {
        console.warn(`🛡️ [RateLimit WhatsApp] Remitente ${cleanFrom} excedió ${SENDER_MAX_MSGS} msgs/min en sucursal ${branch.name}. Mensaje descartado.`);
        return null;
      }
    }

    // 3. FILTRO DE MODO PRUEBAS (Protección de chats personales en demos)
    if (aiConfig && aiConfig.testMode && aiConfig.testPhoneNumber && aiConfig.testPhoneNumber.trim() !== '') {
      const authorized = aiConfig.testPhoneNumber.trim();
      const isAllowed = isAuthorizedTester(authorized, {
        cleanFrom,
        extraPhone,
        lid,
        rawSender,
        contactName
      });

      if (!isAllowed) {
        console.log(`🔒 [Modo Pruebas Activo] Mensaje de "${cleanFrom}" (Nombre: "${contactName || 'N/A'}", LID: "${lid || 'N/A'}") ignorado. Solo se responderá al contacto/usuario autorizado: "${authorized}".`);
        return null;
      }
      console.log(`✅ [Modo Pruebas] Mensaje de "${cleanFrom}" (${contactName || 'Sin Nombre'}) autorizado (coincide con "${authorized}"). Procesando con IA...`);
    }

    // 4. Buscar o crear la conversación
    let conversation = await Conversation.findOne({ 
      branch: branch._id, 
      customerNumber: cleanFrom 
    });

    if (!conversation) {
      conversation = new Conversation({
        branch: branch._id,
        customerNumber: cleanFrom,
        customerName: contactName || undefined,
        messages: []
      });
      conversation.shortId = conversation._id.toString().slice(-4).toUpperCase();
    } else {
      if (contactName && !conversation.customerName) {
        conversation.customerName = contactName;
      }
      if (!conversation.shortId && conversation._id) {
        conversation.shortId = conversation._id.toString().slice(-4).toUpperCase();
      }
    }

    // 4.5. VERIFICACIÓN DE PAUSA AUTOMÁTICA DEL BOT ("Hacerse a un lado" tras reserva/pedido o intervención manual)
    if (conversation.pauseReason === 'manual' || conversation.botPausedUntil) {
      const now = new Date();
      const isManualPause = conversation.pauseReason === 'manual';
      const pausedUntilDate = conversation.botPausedUntil ? new Date(conversation.botPausedUntil) : null;
      if (isManualPause || (pausedUntilDate && now < pausedUntilDate)) {
        const displayMsg = messageText || `[${mediaType || 'Multimedia'}]`;
        conversation.messages.push({ role: 'user', content: displayMsg });
        conversation.lastInteraction = now;
        await conversation.save();

        const pauseUntilStr = isManualPause
          ? 'Pausa manual (hasta reactivación del administrador)'
          : pausedUntilDate.toLocaleString('es-CO', { timeZone: 'America/Bogota' });
        console.log(`⏸️ [Bot en Pausa] Mensaje de ${cleanFrom} (Chat #${conversation.shortId}) registrado sin respuesta de IA. Modo: ${pauseUntilStr}.`);

        // Si el administrador de la sucursal tiene un número distinto al WhatsApp conectado de la sucursal,
        // reenviarle el mensaje con el #ID para que pueda atender o responder al cliente si lo desea.
        if (branchAdminPhone && !isPhoneMatch(branchAdminPhone, branch.whatsappPhoneNumber) && !isPhoneMatch(branchAdminPhone, cleanFrom)) {
          const forwardMsg = [
            `📩 *MENSAJE DIRECTO DE CLIENTE (BOT EN PAUSA) - ${branch.name}*`,
            `🆔 *ID Conversación:* #${conversation.shortId}`,
            `👤 *Cliente:* ${conversation.customerName || 'Cliente'} (${cleanFrom})`,
            `💬 *Mensaje:* "${displayMsg}"`,
            `⏱️ *Bot en pausa:* ${pauseUntilStr}`,
            ``,
            `✍️ *Para responderle por medio del bot, responde a este mensaje o escribe:*`,
            `#${conversation.shortId} Tu respuesta aquí`
          ].join('\n');
          await sendOutboundWhatsAppMessage(branch, branchAdminPhone, forwardMsg);
        }

        return null;
      } else {
        // El tiempo de pausa (Check-Out de hotel o 40 min de entrega de pedido) ya se cumplió -> Reactivar bot automáticamente
        console.log(`▶️ [Bot Reactivado] El periodo de pausa (${conversation.pauseReason}) finalizó para ${cleanFrom} (Chat #${conversation.shortId}). Retomando atención con IA.`);
        conversation.botPausedUntil = null;
        conversation.pauseReason = 'none';
      }
    }

    // 5. VALIDACIÓN DE FORMATO: ¿Es media (imagen, audio, captura, etc.) o contenido sin texto alfanumérico ni emojis?
    const hasAlphanumericOrEmoji = /[a-zA-Z0-9\u00C0-\u017F]|\p{Extended_Pictographic}/u.test(messageText);
    const isNonTextOrUnsupported = hasMedia || !hasAlphanumericOrEmoji;

    if (isNonTextOrUnsupported) {
      let userDisplayContent = messageText;
      let reminderResponse = '';

      if (mediaType === 'audio' || mediaType === 'ptt' || mediaType === 'voice') {
        userDisplayContent = messageText ? `[Nota de voz / Audio]: ${messageText}` : '[Nota de voz / Audio]';
        reminderResponse = 'Hola 😊 Por este canal no puedo escuchar notas de voz ni audios, únicamente puedo procesar mensajes de texto y emojis. ¿Podrías escribir lo que necesitas para ayudarte con gusto?';
      } else if (mediaType === 'image') {
        userDisplayContent = messageText ? `[Imagen / Captura]: ${messageText}` : '[Imagen / Captura de pantalla]';
        if (messageText) {
          reminderResponse = 'Hola 😊 Por este medio no puedo visualizar imágenes ni capturas de pantalla, solo procesar texto y emojis. ¿Podrías indicarme por escrito los detalles de tu consulta para ayudarte con gusto?';
        } else {
          reminderResponse = 'Hola 😊 Te comento que por este chat no puedo ver imágenes ni capturas de pantalla, únicamente procesar mensajes de texto y emojis. Por favor, escríbeme los detalles de lo que necesitas y con gusto te colaboro.';
        }
      } else if (mediaType === 'video') {
        userDisplayContent = messageText ? `[Video]: ${messageText}` : '[Video]';
        reminderResponse = 'Hola 😊 Por este canal no puedo reproducir videos, únicamente puedo leer mensajes de texto y emojis. Por favor cuéntame por escrito lo que necesitas y con gusto te asisto.';
      } else if (mediaType === 'document') {
        userDisplayContent = messageText ? `[Documento adjunto]: ${messageText}` : '[Documento adjunto]';
        reminderResponse = 'Hola 😊 Por este chat no puedo abrir documentos o archivos adjuntos, este canal funciona exclusivamente con texto y emojis. Por favor escríbeme tu consulta en texto y con gusto te ayudo.';
      } else if (mediaType === 'sticker') {
        userDisplayContent = '[Sticker]';
        reminderResponse = 'Hola 😊 Te recuerdo de forma sutil que este chat es únicamente para mensajes de texto y emojis. Por favor escríbeme lo que necesitas por escrito y con gusto te ayudo.';
      } else {
        userDisplayContent = messageText || '[Contenido no admitido]';
        reminderResponse = 'Hola 😊 Te recuerdo de forma sutil que este canal de atención funciona únicamente con mensajes de texto y emojis. Por favor escríbeme tu consulta por aquí y con mucho gusto te ayudo.';
      }

      console.log(`[Validación Texto] Detectado contenido no textual (${mediaType || 'sin texto alfanumérico/emoji'}) de ${cleanFrom}. Enviando recordatorio sutil.`);

      // Guardar en el historial de la conversación
      conversation.messages.push({ role: 'user', content: userDisplayContent });
      conversation.messages.push({ role: 'assistant', content: reminderResponse });
      conversation.lastInteraction = Date.now();
      await conversation.save();

      // Enviar respuesta por el canal correspondiente
      if ((gateway === 'whatsapp_web' || gateway === 'baileys') && typeof replyCallback === 'function') {
        await replyCallback(reminderResponse);
        console.log(`[${gateway}] Recordatorio enviado a ${cleanFrom}: "${reminderResponse}"`);
      } else if (branch.whatsappNumberId && branch.accessToken) {
        await sendTextMessage(branch.whatsappNumberId, branch.accessToken, cleanFrom, reminderResponse);
        if (messageId) {
          await markAsRead(branch.whatsappNumberId, branch.accessToken, messageId);
        }
        console.log(`[MetaAPI] Recordatorio enviado a ${cleanFrom}: "${reminderResponse}"`);
      }

      return reminderResponse;
    }


    // Historial reciente: máximo últimos 21 días (3 semanas) y hasta 10 mensajes
    const THREE_WEEKS_MS = 21 * 24 * 60 * 60 * 1000;
    const historyCutoff = Date.now() - THREE_WEEKS_MS;
    const history = conversation.messages
      .filter(msg => !msg.timestamp || new Date(msg.timestamp).getTime() >= historyCutoff)
      .slice(-10)
      .map(msg => ({
        role: msg.role,
        content: msg.content
      }));

    // 5. Preparar contexto adicional (ej: disponibilidad en tiempo real de Google Calendar y tarifas por fecha)
    let extraContext = {};
    let photoSuitePolicy = null;
    let busyEventsForWeb = [];
    let calendarFetchFailed = false;
    const promptCombined = `${aiConfig?.basePrompt || ''} ${aiConfig?.menuContent || ''}`;
    const isNoireBlancHotel = /\bnoire\b/i.test(promptCombined) && /\bblanc\b/i.test(promptCombined);
    if (aiConfig && (aiConfig.calendarSyncEnabled || aiConfig.businessType === 'hotel' || isNoireBlancHotel)) {
      try {
        const {
          getCalendarBusyRanges,
          resolvePhotoSuitePolicy,
          formatCalendarAvailabilityForPrompt,
          extractQueriedDatesFromText
        } = require('../services/googleCalendarService');

        const recentText = [
          ...history.slice(-4).map(m => m.content || ''),
          messageText || ''
        ].join(' ');
        const queriedDates = extractQueriedDatesFromText(recentText, new Date());

        let busyEvents = [];
        if (aiConfig.calendarSyncEnabled) {
          // Consultar desde 60 días atrás para detectar también reservaciones aplazadas recientes
          let minDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
          let maxDate = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
          for (const qYmd of queriedDates) {
            const qDate = new Date(`${qYmd}T12:00:00-05:00`);
            if (!isNaN(qDate.getTime())) {
              const qMin = new Date(qDate.getTime() - 15 * 24 * 60 * 60 * 1000);
              const qMax = new Date(qDate.getTime() + 30 * 24 * 60 * 60 * 1000);
              if (qMin < minDate) minDate = qMin;
              if (qMax > maxDate) maxDate = qMax;
            }
          }
          busyEvents = await getCalendarBusyRanges(aiConfig, minDate, maxDate, { throwOnError: true });
        }
        busyEventsForWeb = busyEvents;

        photoSuitePolicy = resolvePhotoSuitePolicy(busyEvents, {
          userMessage: messageText,
          history
        });

        extraContext.calendarAvailability = formatCalendarAvailabilityForPrompt(busyEvents, {
          userMessage: messageText,
          history,
          aiConfig,
          customerContext: {
            cleanFrom,
            extraPhone,
            contactName,
            customerName: conversation.customerName
          }
        });
      } catch (calErr) {
        calendarFetchFailed = true;
        console.error('🚨 [GoogleCalendar] Fallo crítico consultando disponibilidad tras 3 intentos:', calErr.message);
      }
    }

    // 5b. Detección de Reserva Web Directa (página web propia del hotel) y detección de idioma inglés
    const webDirectReservation = parseDirectWebReservationMessage(messageText);
    const isIncomingEnglish = detectEnglishMessage(messageText);
    let webDirectAvailability = null;

    if (webDirectReservation) {
      try {
        const {
          buildOccupancyByNight,
          addDaysToDateStr,
          getNoireBlancNightRateInfo
        } = require('../services/googleCalendarService');

        const nightsMap = buildOccupancyByNight(busyEventsForWeb || [], { isNoireBlancHotel });
        const stayNights = [];
        if (webDirectReservation.checkInYmd) {
          let cursor = webDirectReservation.checkInYmd;
          const endYmd = webDirectReservation.checkOutYmd || addDaysToDateStr(cursor, Math.max(1, webDirectReservation.nights || 1));
          let safety = 0;
          while (cursor < endYmd && safety < 30) {
            stayNights.push(cursor);
            cursor = addDaysToDateStr(cursor, 1);
            safety += 1;
          }
          if (stayNights.length === 0) stayNights.push(webDirectReservation.checkInYmd);
        }

        const wantsNoire = /\bnoire\b/i.test(webDirectReservation.suite || '');
        const wantsBlanc = /\bblanc\b/i.test(webDirectReservation.suite || '');
        let noireAllFree = stayNights.length > 0;
        let blancAllFree = stayNights.length > 0;
        let officialTotal = 0;

        for (const nightYmd of stayNights) {
          const occ = nightsMap.get(nightYmd) || new Set();
          if (occ.has('Noire') || occ.has('General')) noireAllFree = false;
          if (occ.has('Blanc') || occ.has('General')) blancAllFree = false;
          const rateInfo = getNoireBlancNightRateInfo(nightYmd);
          if (rateInfo) officialTotal += rateInfo.priceCop;
        }

        let requestedSuiteAvailable = true;
        if (wantsNoire && !wantsBlanc) requestedSuiteAvailable = noireAllFree;
        else if (wantsBlanc && !wantsNoire) requestedSuiteAvailable = blancAllFree;
        else requestedSuiteAvailable = noireAllFree || blancAllFree;

        const alternativeSuiteAvailable = wantsNoire ? (blancAllFree ? 'Suite Blanc' : null)
          : wantsBlanc ? (noireAllFree ? 'Suite Noire' : null)
          : null;

        webDirectAvailability = {
          stayNights,
          requestedSuiteAvailable,
          alternativeSuiteAvailable,
          noireAllFree,
          blancAllFree,
          officialTotal
        };

        const langLabel = webDirectReservation.isEnglish ? 'INGLÉS (English)' : 'ESPAÑOL';
        if (requestedSuiteAvailable) {
          extraContext.webDirectContext = [
            `🌐 SOLICITUD DE RESERVA WEB DIRECTA DETECTADA (SIN COMISIÓN — CANAL PROPIO DEL HOTEL):`,
            `• Código de reserva web: ${webDirectReservation.code || 'N/A'}`,
            `• Suite solicitada: ${webDirectReservation.suite || 'Por confirmar'}`,
            `• Fechas: Check-in ${webDirectReservation.checkInYmd || webDirectReservation.checkInRaw} → Check-out ${webDirectReservation.checkOutYmd || webDirectReservation.checkOutRaw} (${stayNights.length} noche(s))`,
            `• Huésped: ${webDirectReservation.customerName || contactName || 'Cliente'} | Personas: ${webDirectReservation.guestsCount}`,
            `• ✅ VERIFICACIÓN EN CALENDARIO OFICIAL: LA SUITE SOLICITADA ESTÁ DISPONIBLE PARA ESAS FECHAS.`,
            `• INSTRUCCIONES OBLIGATORIAS PARA ESTA RESPUESTA (Responde en ${langLabel}):`,
            `  1. Saluda cordialmente por su nombre, reconoce su solicitud web y código de reserva (${webDirectReservation.code || 'web'}).`,
            `  2. Confirma explícitamente que las fechas y la suite solicitada ESTÁN DISPONIBLES en nuestro calendario oficial.`,
            `  3. Comparte de inmediato las condiciones y medios de pago oficiales: anticipo mínimo del 60 % o pago total, mediante transferencia bancaria a Bancolombia, Nequi, DaviPlata y tarjetas débito o crédito.`,
            `  4. Indícale con calidez que a partir de este momento nuestro administrador continuará atendiéndolo(a) personalmente por este mismo chat para verificar la transferencia y finalizar todos los detalles de su reserva.`,
            `  5. NO incluyas etiqueta <RESERVATION_JSON> ni <ADMIN_QUERY_JSON> (el sistema ya registra la reserva web directa sin comisión y pone el bot en pausa automáticamente para el administrador).`
          ].join('\n');
        } else {
          extraContext.webDirectContext = [
            `🌐 SOLICITUD DE RESERVA WEB DIRECTA DETECTADA — SUITE NO DISPONIBLE EN ESAS FECHAS:`,
            `• Código de reserva web: ${webDirectReservation.code || 'N/A'}`,
            `• Suite solicitada: ${webDirectReservation.suite || 'Por confirmar'}`,
            `• Fechas: Check-in ${webDirectReservation.checkInYmd || webDirectReservation.checkInRaw} → Check-out ${webDirectReservation.checkOutYmd || webDirectReservation.checkOutRaw}`,
            `• ❌ VERIFICACIÓN EN CALENDARIO OFICIAL: La ${webDirectReservation.suite || 'suite solicitada'} NO está disponible para esas fechas.`,
            alternativeSuiteAvailable
              ? `• ✅ ALTERNATIVA DISPONIBLE PARA LAS MISMAS FECHAS: La *${alternativeSuiteAvailable}* SÍ está disponible. Ofrécela en positivo de inmediato.`
              : `• ❌ Ambas suites están ocupadas en esas fechas. Infórmale amablemente y ofrécele las fechas cercanas disponibles del calendario.`,
            `• Responde en ${langLabel}, sin enviar aún los datos de transferencia hasta que el cliente confirme una fecha/suite disponible.`
          ].join('\n');
        }
      } catch (webErr) {
        console.warn('[WebDirect] Error verificando disponibilidad de reserva web directa:', webErr.message);
      }
    }

    if (isIncomingEnglish) {
      extraContext.languagePreferenceContext = [
        `🌍 IDIOMA DETECTADO: INGLÉS (ENGLISH)`,
        `1. Responde completamente en INGLÉS de forma cálida, natural y profesional (adaptando saludos, información, tarifas y medios de pago al inglés).`,
        `2. Al final de tu respuesta, pregunta cordialmente EN INGLÉS en qué idioma se le facilita más continuar con su reserva y comparte esta lista clara de idiomas que comprendes:`,
        `   • English`,
        `   • Español (Spanish)`,
        `   • Français (French)`,
        `   • Português (Portuguese)`,
        `   • Italiano (Italian)`,
        `   • Deutsch (German)`
      ].join('\n');
    }

    // 6. Llamada al motor dinámico de IA (Gemini, OpenAI, o DeepSeek) con directrices de concisión
    let rawResponse;
    try {
      rawResponse = await generateDynamicResponse(aiConfig, messageText, history, extraContext);
    } catch (aiError) {
      console.error('[AI Fallback] Error en servicio de IA (agotamiento de tokens/cuota o indisponibilidad):', aiError.message);

      const contactPhone = branch?.phone ? ` al ${branch.phone}` : '';
      const technicalFallbackMsg = `Lo lamento, por el momento no te puedo seguir atendiendo estamos presentando problemas técnicos por favor comunícate con un agente humano${contactPhone}.`;

      // Guardar en la base de datos la interacción con el mensaje de contingencia para que se vea en el panel de chats
      conversation.messages.push({ role: 'user', content: messageText });
      conversation.messages.push({ role: 'assistant', content: technicalFallbackMsg });
      conversation.lastInteraction = Date.now();
      await conversation.save();

      // Enviar la respuesta por el canal correspondiente (Baileys, WhatsApp Web o Meta API)
      if ((gateway === 'whatsapp_web' || gateway === 'baileys') && typeof replyCallback === 'function') {
        await replyCallback(technicalFallbackMsg);
        console.log(`[${gateway}] Contingencia (sin tokens/error IA) enviada a ${cleanFrom}: "${technicalFallbackMsg}"`);
      } else if (branch.whatsappNumberId && branch.accessToken) {
        await sendTextMessage(branch.whatsappNumberId, branch.accessToken, cleanFrom, technicalFallbackMsg);
        if (messageId) {
          await markAsRead(branch.whatsappNumberId, branch.accessToken, messageId);
        }
        console.log(`[MetaAPI] Contingencia (sin tokens/error IA) enviada a ${cleanFrom}: "${technicalFallbackMsg}"`);
      }

      // Notificar al WhatsApp del administrador (573113414361) con el diagnóstico exacto de la falla
      await notifyAdminFailure({
        branch,
        aiConfig,
        cleanFrom,
        contactName,
        messageText,
        error: aiError
      });

      return technicalFallbackMsg;
    }

    // 7. Extraer JSON de pedido, reservación, consulta al administrador o envío de documentos si existe
    let cleanResponse = rawResponse;
    let orderData = null;
    let reservationData = null;
    let adminQueryData = null;
    let requestedDocuments = [];

    if (cleanResponse.includes('<ORDER_JSON>')) {
      const match = cleanResponse.match(/<ORDER_JSON>([\s\S]*?)<\/ORDER_JSON>/);
      if (match && match[1]) {
        try {
          orderData = JSON.parse(match[1].trim());
          cleanResponse = cleanResponse.replace(/<ORDER_JSON>[\s\S]*?<\/ORDER_JSON>/g, '').trim();
        } catch (e) {
          console.error('Error parseando JSON de pedido:', e);
        }
      }
    }

    if (cleanResponse.includes('<RESERVATION_JSON>')) {
      const match = cleanResponse.match(/<RESERVATION_JSON>([\s\S]*?)<\/RESERVATION_JSON>/);
      if (match && match[1]) {
        try {
          reservationData = JSON.parse(match[1].trim());
          cleanResponse = cleanResponse.replace(/<RESERVATION_JSON>[\s\S]*?<\/RESERVATION_JSON>/g, '').trim();
        } catch (e) {
          console.error('Error parseando JSON de reservación:', e);
        }
      }
    }

    if (cleanResponse.includes('<ADMIN_QUERY_JSON>')) {
      const match = cleanResponse.match(/<ADMIN_QUERY_JSON>([\s\S]*?)<\/ADMIN_QUERY_JSON>/);
      if (match && match[1]) {
        try {
          adminQueryData = JSON.parse(match[1].trim());
          cleanResponse = cleanResponse.replace(/<ADMIN_QUERY_JSON>[\s\S]*?<\/ADMIN_QUERY_JSON>/g, '').trim();
        } catch (e) {
          console.error('Error parseando JSON de consulta al administrador:', e);
        }
      }
    }

    if (cleanResponse.includes('<SEND_DOCUMENT_JSON>')) {
      const match = cleanResponse.match(/<SEND_DOCUMENT_JSON>([\s\S]*?)<\/SEND_DOCUMENT_JSON>/);
      if (match && match[1]) {
        try {
          const docJson = JSON.parse(match[1].trim());
          if (Array.isArray(docJson.files)) {
            requestedDocuments.push(...docJson.files);
          } else if (docJson.file || docJson.name) {
            requestedDocuments.push(docJson.file || docJson.name);
          }
          cleanResponse = cleanResponse.replace(/<SEND_DOCUMENT_JSON>[\s\S]*?<\/SEND_DOCUMENT_JSON>/g, '').trim();
        } catch (e) {
          console.error('Error parseando JSON de envío de documento:', e);
        }
      }
    }

    // También soportar sintaxis directa [ENVIAR_DOC: NombreArchivo] si la IA la incluyó en el texto
    const inlineDocMatches = [...cleanResponse.matchAll(/\[ENVIAR_DOC:\s*([^\]]+)\]/gi)];
    if (inlineDocMatches.length > 0) {
      for (const m of inlineDocMatches) {
        if (m[1]) requestedDocuments.push(m[1].trim());
      }
      cleanResponse = cleanResponse.replace(/\[ENVIAR_DOC:\s*[^\]]+\]/gi, '').trim();
    }

    // Limpiar posibles etiquetas internas no cerradas, conectores huérfanos y saltos de línea excesivos
    cleanResponse = cleanResponse
      .replace(/<(?:ORDER_JSON|RESERVATION_JSON|ADMIN_QUERY_JSON|SEND_DOCUMENT_JSON)>[\s\S]*$/gi, '')
      .replace(/\bmediante\s+(?=para\s+que\b)/gi, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    // Salvaguarda determinística de tarifas para La Font Ecolodge (Suites Noire y Blanc):
    // Evita que un signo "$" quede huérfano sin número o que se cuele una tarifa alucinada (ej. $350.000)
    if (isNoireBlancHotel) {
      try {
        const { extractQueriedDatesFromText, getNoireBlancNightRateInfo } = require('../services/googleCalendarService');
        const recentTextForRate = [...history.slice(-4).map(m => m.content || ''), messageText || ''].join(' ');
        const qDates = extractQueriedDatesFromText(recentTextForRate, new Date());
        const targetYmd = qDates[0] || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
        const rateInfo = getNoireBlancNightRateInfo(targetYmd);
        const exactPriceStr = rateInfo ? rateInfo.formattedPrice.replace(' COP', '') : '$550.000';

        // Reemplazar signos '$' huérfanos sin dígitos (ej: "disponible por $ en nuestra tarifa")
        cleanResponse = cleanResponse.replace(/\$(?=\s+[a-zA-ZáéíóúñÁÉÍÓÚÑ])/g, exactPriceStr);
        // Reemplazar tarifa alucinada de 350.000 / 350,000 si apareciera
        cleanResponse = cleanResponse.replace(/\$?\s*350[.,]000\b/g, exactPriceStr);

        // [CalendarGuard] Si falló la consulta real a Google Calendar y el cliente preguntó por fechas/disponibilidad,
        // JAMÁS adivinar ni confirmar disponibilidad sin datos reales: escalar al administrador de inmediato.
        if (calendarFetchFailed && aiConfig?.calendarSyncEnabled) {
          const { hasReservationOrAvailabilityIntent } = require('../services/googleCalendarService');
          const askedDates = extractQueriedDatesFromText(messageText || '', new Date()).length > 0;
          if (askedDates || hasReservationOrAvailabilityIntent(messageText || '') || webDirectReservation) {
            console.error('🚨 [CalendarGuard] Bloqueando respuesta sin datos reales de Google Calendar; escalando al administrador.');
            cleanResponse = 'En este momento estoy verificando la disponibilidad exacta en nuestro calendario directamente con el administrador para darte una confirmación 100 % segura. En unos instantes te respondo por este mismo chat. 🌿✨';
            adminQueryData = {
              detected: true,
              question: `Fallo temporal leyendo Google Calendar. Cliente consultó disponibilidad: "${messageText}"`
            };
          }
        }

        // [CalendarGuard] Salvaguarda determinística anti-contradicción entre respuesta de la IA y Google Calendar real
        if (!calendarFetchFailed && photoSuitePolicy && photoSuitePolicy.hasDefinedDate && Array.isArray(photoSuitePolicy.stayNights) && photoSuitePolicy.stayNights.length > 0 && !webDirectReservation) {
          const { addDaysToDateStr } = require('../services/googleCalendarService');
          const normResp = normalizeText(cleanResponse);
          const saysNoireBusy = /suite\s+noire[^.\n]{0,55}(?:ocupad|no\s+(?:esta|se\s+encuentra|tiene|hay)\s+disponib|reservad)|(?:no\s+(?:tenemos|hay)\s+disponib[^.\n]{0,40}suite\s+noire)/i.test(normResp);
          const saysBlancBusy = /suite\s+blanc[^.\n]{0,55}(?:ocupad|no\s+(?:esta|se\s+encuentra|tiene|hay)\s+disponib|reservad)|(?:no\s+(?:tenemos|hay)\s+disponib[^.\n]{0,40}suite\s+blanc)/i.test(normResp);
          const saysNoireFree = /(?:tenemos|hay|esta|se\s+encuentra)\s+disponible[^.\n]{0,35}suite\s+noire|suite\s+noire[^.\n]{0,35}(?:esta|se\s+encuentra)\s+disponible/i.test(normResp);
          const saysBlancFree = /(?:tenemos|hay|esta|se\s+encuentra)\s+disponible[^.\n]{0,35}suite\s+blanc|suite\s+blanc[^.\n]{0,35}(?:esta|se\s+encuentra)\s+disponible/i.test(normResp);
          const saysNoneAvailable = /\b(ambas\s+suites[^.\n]{0,35}(?:ocupad|reservad)|no\s+(?:tenemos|hay)\s+disponibilidad\s+(?:en\s+ninguna|para\s+es[ae]s?\s+(?:fecha|noche)))\b/i.test(normResp);

          let calendarContradiction = false;
          if (photoSuitePolicy.noireAvailable && !photoSuitePolicy.blancAvailable) {
            if (saysNoireBusy || saysBlancFree || saysNoneAvailable) calendarContradiction = true;
          } else if (!photoSuitePolicy.noireAvailable && photoSuitePolicy.blancAvailable) {
            if (saysBlancBusy || saysNoireFree || saysNoneAvailable) calendarContradiction = true;
          } else if (photoSuitePolicy.noireAvailable && photoSuitePolicy.blancAvailable) {
            if (saysNoireBusy || saysBlancBusy || saysNoneAvailable) calendarContradiction = true;
          } else if (!photoSuitePolicy.noireAvailable && !photoSuitePolicy.blancAvailable) {
            if (saysNoireFree || saysBlancFree) calendarContradiction = true;
          }

          if (calendarContradiction) {
            console.warn(`🚨 [CalendarGuard] Contradicción detectada entre IA y Google Calendar para noches [${photoSuitePolicy.stayNights.join(', ')}] (Noire=${photoSuitePolicy.noireAvailable}, Blanc=${photoSuitePolicy.blancAvailable}). Corrigiendo respuesta determinísticamente.`);
            const nights = photoSuitePolicy.stayNights;
            const checkInYmd = nights[0];
            const checkOutYmd = addDaysToDateStr(nights[nights.length - 1], 1);
            const fmtShort = (ymd) => {
              const [yy, mm, dd] = ymd.split('-').map(Number);
              return new Intl.DateTimeFormat('es-CO', { timeZone: 'UTC', day: 'numeric', month: 'long' }).format(new Date(Date.UTC(yy, mm - 1, dd, 12, 0, 0)));
            };
            const breakdownLines = [];
            let totalCop = 0;
            for (const ny of nights) {
              const ri = getNoireBlancNightRateInfo(ny);
              const price = ri ? ri.priceCop : 550000;
              totalCop += price;
              const isPrem = price === 750000;
              breakdownLines.push(`• Noche del ${fmtShort(ny)}: $${price.toLocaleString('es-CO')} COP (${isPrem ? 'tarifa de Experiencia Premium Fin de Semana y Festivos, incluye late check-out hasta la 1:30 p. m.' : 'tarifa Estándar, check-out a las 12:00 m.'})`);
            }
            const rangeText = nights.length === 1
              ? `la noche del ${fmtShort(checkInYmd)} al ${fmtShort(checkOutYmd)}`
              : `las ${nights.length} noches del ${fmtShort(checkInYmd)} al ${fmtShort(checkOutYmd)}`;
            const totalLine = nights.length === 1
              ? `a un valor de *$${totalCop.toLocaleString('es-CO')} COP* (para 2 adultos con desayuno artesanal incluido).`
              : `con el siguiente valor para 2 adultos (desayuno artesanal incluido):\n${breakdownLines.join('\n')}\n*Valor total (${nights.length} noches): $${totalCop.toLocaleString('es-CO')} COP.*`;

            if (photoSuitePolicy.noireAvailable && !photoSuitePolicy.blancAvailable) {
              cleanResponse = `¡Sí! 🌿 Para ${rangeText} tenemos disponible la *Suite Noire* ${totalLine}\n\n¿Te gustaría que avancemos con tu reserva o prefieres que te comparta más detalles? ✨`;
            } else if (!photoSuitePolicy.noireAvailable && photoSuitePolicy.blancAvailable) {
              cleanResponse = `¡Sí! 🌿 Para ${rangeText} tenemos disponible la *Suite Blanc* ${totalLine}\n\n¿Te gustaría que avancemos con tu reserva o prefieres que te comparta más detalles? ✨`;
            } else if (photoSuitePolicy.noireAvailable && photoSuitePolicy.blancAvailable) {
              cleanResponse = `¡Sí! 🌿 Para ${rangeText} tenemos disponibles nuestras dos suites (*Suite Noire* y *Suite Blanc*) ${totalLine}\n\n¿Cuál de las dos suites te gustaría elegir para tu estadía? ✨`;
            } else {
              cleanResponse = `Para ${rangeText} nuestras dos suites (*Suite Noire* y *Suite Blanc*) ya se encuentran reservadas. 🌿 Si deseas, compárteme otras fechas que tengas en mente y con mucho gusto verifico de inmediato la disponibilidad para ti. ✨`;
            }
          }
        }
      } catch (sanErr) {
        console.warn('[RateSafeguard] Error aplicando salvaguarda de tarifa:', sanErr.message);
      }
    }

    // Salvaguarda: Evitar que cleanResponse quede vacía o solo con espacios tras limpiar tags
    if (!cleanResponse || !cleanResponse.trim()) {
      const isAffirmation = /^(s[ií]|claro|por supuesto|eso estoy pensando|me gustar[ií]a|correcto|de acuerdo)\b/i.test((messageText || '').trim());
      if (isNoireBlancHotel && isAffirmation) {
        cleanResponse = '¡Qué maravilla! 🌿✨ En La Font Ecolodge contamos con dos suites exclusivas para desconectarte y disfrutar de la naturaleza: la *Suite Noire* y la *Suite Blanc* (ambas con jacuzzi privado, vista panorámica, cama King y desayuno incluido).\n\n¿Tienes alguna fecha en mente para tu estadía o te gustaría que te comparta fotos y detalles para ayudarte a elegir? ☕✨';
      } else {
        cleanResponse = '¡Con mucho gusto! 🌿 Cuéntame qué fechas tienes en mente o qué te gustaría conocer para brindarte toda la información con gusto.';
      }
    }

    // Si hay consulta para el administrador, registrarla en la conversación
    if (adminQueryData && adminQueryData.detected) {
      const questionToAsk = (adminQueryData.question || messageText).trim();
      conversation.pendingAdminQueries.push({
        question: questionToAsk,
        askedAt: new Date()
      });
    }

    // 8. Guardar mensajes en la base de datos
    conversation.messages.push({ role: 'user', content: messageText });
    conversation.messages.push({ role: 'assistant', content: cleanResponse });
    conversation.lastInteraction = Date.now();
    await conversation.save();

    // 8.5. Si la IA no tenía la respuesta, enviar la pregunta con el #ID al WhatsApp del administrador de la sucursal
    if (adminQueryData && adminQueryData.detected && branchAdminPhone) {
      const alertKey = `${branch._id}:${cleanFrom}`;
      if (checkWindowLimit(adminAlertRateMap, alertKey, ADMIN_ALERT_MAX_PER_CHAT, ADMIN_ALERT_WINDOW_MS)) {
        const questionToAsk = String(adminQueryData.question || messageText).trim().slice(0, 800);
        const adminQueryAlert = [
          `❓ *CONSULTA DE CLIENTE - ${branch.name}*`,
          `🆔 *ID Conversación:* #${conversation.shortId}`,
          `👤 *Cliente:* ${conversation.customerName || contactName || 'Cliente'} (${cleanFrom})`,
          `💬 *Pregunta:* "${questionToAsk}"`,
          ``,
          `📲 *Para responderle al cliente a través del bot, responde a este mensaje o envía el ID seguido de tu respuesta:*`,
          `#${conversation.shortId} Tu respuesta aquí`
        ].join('\n');

        await sendOutboundWhatsAppMessage(branch, branchAdminPhone, adminQueryAlert);
        console.log(`[AdminQuery] ❓ Pregunta escalada al administrador (${branchAdminPhone}) con ID #${conversation.shortId}: "${questionToAsk}"`);
      } else {
        console.warn(`🛡️ [AdminQuery] Límite de alertas alcanzado para ${cleanFrom}; alerta suprimida para evitar spam al administrador.`);
      }
    }

    // 9. Si hay un pedido o reservación detectada, validar datos (mitigación Prompt Injection), guardarla y pausar el bot
    if (orderData && orderData.detected) {
      const rawTotal = Number(orderData.total);
      const safeTotal = Number.isFinite(rawTotal) && rawTotal >= 0 && rawTotal <= 100000000 ? rawTotal : 0;
      const safeItems = Array.isArray(orderData.items)
        ? orderData.items.slice(0, 50).map(item => ({
            name: String(item?.name || 'Producto').slice(0, 150),
            quantity: Math.max(1, Math.min(100, Number(item?.quantity) || 1)),
            price: Math.max(0, Math.min(100000000, Number(item?.price) || 0))
          }))
        : [];

      let commissionAmount = 0;
      if (branch.business && typeof branch.business.commission === 'number') {
        commissionAmount = (safeTotal * branch.business.commission) / 100;
      }

      const newOrder = new Order({
        branch: branch._id,
        customerPhone: cleanFrom,
        customerName: contactName || undefined,
        items: safeItems,
        total: safeTotal,
        deliveryAddress: orderData.deliveryAddress ? String(orderData.deliveryAddress).slice(0, 300) : '',
        status: 'pending',
        commissionStatus: 'pending',
        commissionAmount: commissionAmount,
        orderType: 'order'
      });
      await newOrder.save();
      console.log('Nuevo pedido registrado:', newOrder._id);

      // Pausar respuestas automáticas del bot por 40 minutos (o el tiempo configurado) mientras se entrega el pedido
      const pauseMinutes = (aiConfig && typeof aiConfig.postOrderPauseMinutes === 'number' && aiConfig.postOrderPauseMinutes > 0)
        ? aiConfig.postOrderPauseMinutes
        : 40;
      const pauseUntilDate = new Date(Date.now() + pauseMinutes * 60 * 1000);
      conversation.botPausedUntil = pauseUntilDate;
      conversation.pauseReason = 'order_active';
      await conversation.save();

      const pauseUntilStr = pauseUntilDate.toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit' });
      console.log(`⏸️ [Pedido Confirmado] Bot en pausa por ${pauseMinutes} min para ${cleanFrom} (Chat #${conversation.shortId}) hasta las ${pauseUntilStr}.`);

      if (branchAdminPhone) {
        const itemsText = Array.isArray(orderData.items)
          ? orderData.items.map(i => `  • ${i.quantity || 1}x ${i.name} ($${i.price || 0})`).join('\n')
          : '  • Ver en panel';
        const orderAlert = [
          `🛍️ *NUEVO PEDIDO CONFIRMADO - ${branch.name}*`,
          `🆔 *ID Conversación:* #${conversation.shortId}`,
          `👤 *Cliente:* ${conversation.customerName || contactName || 'Cliente'} (${cleanFrom})`,
          `📦 *Detalle:*`,
          itemsText,
          `💵 *Total:* $${orderData.total || 0}`,
          orderData.deliveryAddress ? `📍 *Dirección:* ${orderData.deliveryAddress}` : '',
          ``,
          `⏸️ *El bot se ha hecho a un lado por ${pauseMinutes} minutos (hasta las ${pauseUntilStr})* mientras se entrega el pedido. Pasado este tiempo, el bot volverá a responder automáticamente.`
        ].filter(Boolean).join('\n');

        await sendOutboundWhatsAppMessage(branch, branchAdminPhone, orderAlert);
      }
    } else if (webDirectReservation && webDirectAvailability && webDirectAvailability.requestedSuiteAvailable) {
      // Reserva Web Directa generada desde la página web propia del hotel:
      // 1. Se registra para trazabilidad con comisión $0 (commissionStatus: 'exempt', bookingSource: 'web_direct')
      // 2. Se marca la conversación como exenta de comisión (no se cobra comisión al hotel)
      // 3. Se pausa el bot automáticamente para dejar el chat directamente con el administrador (verificación de transferencia)
      const safeWebTotal = webDirectReservation.estimatedTotal || webDirectAvailability.officialTotal || 0;
      const parsedWebIn = webDirectReservation.checkInYmd ? new Date(`${webDirectReservation.checkInYmd}T15:00:00-05:00`) : null;
      const parsedWebOut = webDirectReservation.checkOutYmd ? new Date(`${webDirectReservation.checkOutYmd}T12:00:00-05:00`) : null;
      const validWebIn = parsedWebIn && !isNaN(parsedWebIn.getTime()) ? parsedWebIn : null;
      const validWebOut = parsedWebOut && !isNaN(parsedWebOut.getTime()) ? parsedWebOut : null;

      const webNotesParts = [
        '[RESERVA WEB DIRECTA - SIN COMISIÓN]',
        webDirectReservation.code ? `Código: ${webDirectReservation.code}` : '',
        webDirectReservation.email ? `Correo: ${webDirectReservation.email}` : '',
        webDirectReservation.contactPhone ? `Tel: ${webDirectReservation.contactPhone}` : '',
        webDirectReservation.experiences ? `Experiencias: ${webDirectReservation.experiences}` : ''
      ].filter(Boolean);

      const newWebOrder = new Order({
        branch: branch._id,
        customerPhone: cleanFrom,
        customerName: String(webDirectReservation.customerName || contactName || '').slice(0, 150),
        items: [{
          name: `Reserva Web Directa: ${String(webDirectReservation.suite || 'Suite').slice(0, 110)}`,
          quantity: 1,
          price: safeWebTotal,
          total: safeWebTotal
        }],
        total: safeWebTotal,
        status: 'pending',
        commissionStatus: 'exempt',
        commissionAmount: 0,
        bookingSource: 'web_direct',
        webReservationCode: webDirectReservation.code || '',
        commissionExempt: true,
        orderType: 'reservation',
        checkIn: validWebIn,
        checkOut: validWebOut,
        guestsCount: Math.max(1, Math.min(30, Number(webDirectReservation.guestsCount) || 2)),
        roomType: String(webDirectReservation.suite || 'Suite').slice(0, 120),
        notes: webNotesParts.join(' | ').slice(0, 500)
      });
      await newWebOrder.save();
      console.log(`🌐 [Reserva Web Directa - Sin Comisión] Registrada (${newWebOrder._id}) Código: ${webDirectReservation.code || 'N/A'}`);

      // Marcar conversación como exenta de comisión y pausar el bot hasta el Check-Out (mín. 24h) para entrega personal al administrador
      const webPauseDate = computeHotelCheckOutPauseDate(webDirectReservation.checkInYmd, webDirectReservation.checkOutYmd);
      conversation.commissionStatus = 'exempt';
      conversation.botPausedUntil = webPauseDate;
      conversation.pauseReason = 'web_direct_handover';
      if (webDirectReservation.customerName && !conversation.customerName) {
        conversation.customerName = webDirectReservation.customerName;
      }
      await conversation.save();

      const webPauseStr = webPauseDate.toLocaleString('es-CO', { timeZone: 'America/Bogota' });
      console.log(`⏸️ [Reserva Web Directa] Bot en pausa para ${cleanFrom} (Chat #${conversation.shortId}) hasta ${webPauseStr} para atención personal del administrador.`);

      if (branchAdminPhone) {
        const webAdminAlert = [
          `🌐 *RESERVA WEB DIRECTA (SIN COMISIÓN) - ${branch.name}*`,
          `🆔 *ID Conversación:* #${conversation.shortId}`,
          webDirectReservation.code ? `🔖 *Código Web:* ${webDirectReservation.code}` : '',
          `👤 *Huésped:* ${webDirectReservation.customerName || conversation.customerName || contactName || 'Cliente'} (${webDirectReservation.contactPhone || cleanFrom})`,
          webDirectReservation.email ? `📧 *Correo:* ${webDirectReservation.email}` : '',
          `🛏️ *Suite:* ${webDirectReservation.suite || 'Por definir'}`,
          `👥 *Huéspedes:* ${webDirectReservation.guestsCount || 2}`,
          `📅 *Check-In:* ${webDirectReservation.checkInYmd || webDirectReservation.checkInRaw || 'Por definir'}`,
          `📅 *Check-Out:* ${webDirectReservation.checkOutYmd || webDirectReservation.checkOutRaw || 'Por definir'}`,
          `💵 *Valor estimado:* $${safeWebTotal.toLocaleString('es-CO')} COP`,
          webDirectReservation.experiences ? `✨ *Experiencias:* ${webDirectReservation.experiences}` : '',
          `✅ *Disponibilidad verificada en calendario:* DISPONIBLE`,
          `💰 *Comisión plataforma:* $0 COP (exenta por reserva web directa)`,
          ``,
          `⏸️ *Se enviaron los medios de pago y el bot quedó en pausa (hasta ${webPauseStr}) para que compruebes la transferencia y atiendas personalmente al cliente.*`
        ].filter(Boolean).join('\n');

        await sendOutboundWhatsAppMessage(branch, branchAdminPhone, webAdminAlert);
      }
    } else if (reservationData && reservationData.detected) {
      const rawResTotal = Number(reservationData.total);
      const safeResTotal = Number.isFinite(rawResTotal) && rawResTotal >= 0 && rawResTotal <= 100000000 ? rawResTotal : 0;
      const safeGuests = Math.max(1, Math.min(30, Number(reservationData.guestsCount) || 1));
      const parsedCheckIn = reservationData.checkIn ? new Date(reservationData.checkIn) : null;
      const parsedCheckOut = reservationData.checkOut ? new Date(reservationData.checkOut) : null;
      const validCheckIn = parsedCheckIn && !isNaN(parsedCheckIn.getTime()) ? parsedCheckIn : null;
      const validCheckOut = parsedCheckOut && !isNaN(parsedCheckOut.getTime()) ? parsedCheckOut : null;

      let commissionAmount = 0;
      if (branch.business && typeof branch.business.commission === 'number') {
        commissionAmount = (safeResTotal * branch.business.commission) / 100;
      }

      // Sincronizar automáticamente con Google Calendar si está activado y las fechas son coherentes
      let googleEvent = null;
      if (aiConfig && aiConfig.calendarSyncEnabled && validCheckIn) {
        try {
          const { createReservationEvent } = require('../services/googleCalendarService');
          googleEvent = await createReservationEvent(aiConfig, {
            ...reservationData,
            total: safeResTotal,
            guestsCount: safeGuests
          }, cleanFrom);
        } catch (gcalErr) {
          console.error('[GoogleCalendar] Error creando evento en Google Calendar:', gcalErr.message);
        }
      }

      const newReservation = new Order({
        branch: branch._id,
        customerPhone: cleanFrom,
        customerName: String(reservationData.customerName || contactName || '').slice(0, 150),
        customerOrigin: String(reservationData.customerOrigin || '').slice(0, 150),
        items: [{
          name: `Reserva: ${String(reservationData.roomType || 'Habitación/Glamping').slice(0, 120)}`,
          quantity: 1,
          price: safeResTotal,
          total: safeResTotal
        }],
        total: safeResTotal,
        status: 'pending',
        commissionStatus: 'pending',
        commissionAmount: commissionAmount,
        orderType: 'reservation',
        checkIn: validCheckIn,
        checkOut: validCheckOut,
        guestsCount: safeGuests,
        roomType: String(reservationData.roomType || 'Habitación/Glamping').slice(0, 120),
        notes: String(reservationData.notes || '').slice(0, 500),
        googleCalendarEventId: googleEvent?.eventId,
        googleCalendarEventLink: googleEvent?.eventLink
      });
      await newReservation.save();
      console.log('Nueva reservación registrada:', newReservation._id, googleEvent ? `(Sincronizada en Google Calendar: ${googleEvent.eventId})` : '');

      // Pausar las respuestas del bot en este chat hasta que venza la estadía / Check-Out
      const checkOutPauseDate = computeHotelCheckOutPauseDate(reservationData.checkIn, reservationData.checkOut);
      conversation.botPausedUntil = checkOutPauseDate;
      conversation.pauseReason = 'reservation_active';
      await conversation.save();

      const checkOutPauseStr = checkOutPauseDate.toLocaleString('es-CO', { timeZone: 'America/Bogota' });
      console.log(`⏸️ [Reserva Hotel Confirmada] Bot en pausa para ${cleanFrom} (Chat #${conversation.shortId}) hasta el Check-Out (${checkOutPauseStr}).`);

      if (branchAdminPhone) {
        const reservationAlert = [
          `🏨 *NUEVA RESERVACIÓN CONFIRMADA - ${branch.name}*`,
          `🆔 *ID Conversación:* #${conversation.shortId}`,
          `👤 *Huésped:* ${reservationData.customerName || conversation.customerName || contactName || 'Cliente'} (${cleanFrom})`,
          reservationData.customerOrigin ? `📍 *Procedencia:* ${reservationData.customerOrigin}` : '',
          `🛏️ *Suite / Alojamiento:* ${reservationData.roomType || 'Por definir'}`,
          `👥 *Huéspedes:* ${reservationData.guestsCount || 1}`,
          `📅 *Check-In:* ${reservationData.checkIn || 'Por definir'}`,
          `📅 *Check-Out:* ${reservationData.checkOut || 'Por definir'}`,
          `💵 *Total:* $${reservationData.total || 0}`,
          reservationData.notes ? `📝 *Notas:* ${reservationData.notes}` : '',
          googleEvent ? `📆 *Google Calendar:* Agendado automáticamente ✅` : '',
          ``,
          `⏸️ *El bot se ha hecho a un lado en este chat hasta finalizar el Check-Out (${checkOutPauseStr})* para que cualquier solicitud del huésped sea atendida por ti. Finalizado el Check-Out, el bot se reactivará automáticamente.`
        ].filter(Boolean).join('\n');

        await sendOutboundWhatsAppMessage(branch, branchAdminPhone, reservationAlert);
      }
    }

    // 10. Enviar la respuesta al cliente por el canal correspondiente
    if ((gateway === 'whatsapp_web' || gateway === 'baileys') && typeof replyCallback === 'function') {
      // Envío mediante Baileys o WhatsApp Web (whatsapp-web.js)
      await replyCallback(cleanResponse);
      console.log(`[${gateway}] Respuesta enviada a ${cleanFrom}: "${cleanResponse}"`);
    } else if (branch.whatsappNumberId && branch.accessToken) {
      // Envío mediante Meta Cloud API
      await sendTextMessage(branch.whatsappNumberId, branch.accessToken, cleanFrom, cleanResponse);
      if (messageId) {
        await markAsRead(branch.whatsappNumberId, branch.accessToken, messageId);
      }
      console.log(`[MetaAPI] Respuesta enviada a ${cleanFrom}: "${cleanResponse}"`);
    } else {
      console.warn(`[Canal no configurado] No se pudo enviar mensaje saliente para ${cleanFrom}`);
    }

    // 11. Si la IA determinó que debe adjuntar uno o más documentos de la Base de Conocimiento (ej. Políticas de Mascotas, Menú PDF)
    if (Array.isArray(aiConfig?.knowledgeSources) && aiConfig.knowledgeSources.length > 0) {
      // Si se acaba de confirmar una reservación, adjuntar automáticamente políticas de cancelación si existe en RAG
      if (reservationData && reservationData.detected) {
        requestedDocuments.push('politicas de cancelacion.jpeg');
      }

      // Respaldo inteligente: si la IA en su texto promete compartir un documento/imagen/carta/menú pero olvidó emitir <SEND_DOCUMENT_JSON>
      const normReply = normalizeText(cleanResponse);
      const normUserMsg = normalizeText(messageText);
      const combinedContext = `${normUserMsg} ${normReply}`;
      const promisesAttachment = /\b(te\s+comparto|adjunto|envio|a\s+continuacion\s+el\s+documento|comparto\s+el\s+documento|comparto\s+la\s+imagen|comparto\s+las\s+imagenes|comparto\s+las\s+fotos|comparto\s+fotos|comparto\s+la\s+carta|comparto\s+el\s+menu|comparto\s+los\s+menus)\b/i.test(normReply);

      // Regla determinística de fotos para La Font Ecolodge (Suites Noire y Blanc) según fecha y disponibilidad:
      // - Antes de definir fecha: mostrar/enviar fotos de las dos cabañas (Noire y Blanc).
      // - Con fecha definida:
      //   • Si ninguna está reservada: mostrar/enviar fotos de las dos cabañas (Noire y Blanc).
      //   • Si Blanc está ocupada: mostrar/enviar SOLO las fotos de Noire.
      //   • Si Noire está ocupada: mostrar/enviar SOLO las fotos de Blanc.
      if (isNoireBlancHotel) {
        const asksForSuitePhotos =
          /\b(foto|fotos|fotografia|fotografias|imagen|imagenes|galeria|recorrido\s+visual)\b/i.test(normUserMsg) ||
          (/\b(ver|mostrar|muestrame|conocer|enviame|mandame|regalame|comparteme)\b/i.test(normUserMsg) &&
            /\b(habitacion|habitaciones|cabana|cabanas|suite|suites|noire|blanc)\b/i.test(normUserMsg));

        const promisesSuitePhotos =
          promisesAttachment &&
          /\b(foto|fotos|fotografia|fotografias|imagen|imagenes)\b/i.test(normReply) &&
          /\b(suite|suites|cabana|cabanas|habitacion|habitaciones|noire|blanc)\b/i.test(normReply);

        const hasSuiteDocRequested = requestedDocuments.some(d => /\b(noire|blanc)\b/i.test(normalizeText(d)));

        const noireSources = aiConfig.knowledgeSources.filter(
          s => s.type === 'file' && /\bnoire\b/i.test(normalizeText(`${s.name} ${s.alias || ''}`))
        );
        const blancSources = aiConfig.knowledgeSources.filter(
          s => s.type === 'file' && /\bblanc\b/i.test(normalizeText(`${s.name} ${s.alias || ''}`))
        );

        const userOnlyAskedNoire = /\bnoire\b/i.test(normUserMsg) && !/\bblanc\b/i.test(normUserMsg);
        const userOnlyAskedBlanc = /\bblanc\b/i.test(normUserMsg) && !/\bnoire\b/i.test(normUserMsg);
        const policyCode = photoSuitePolicy?.policyCode || 'NO_DATE_SHOW_BOTH';

        if (policyCode === 'DATE_BLANC_BUSY_SHOW_ONLY_NOIRE') {
          // Blanc está ocupada para la fecha definida -> Prohibido enviar fotos de Blanc, enviar solo Noire
          requestedDocuments = requestedDocuments.filter(doc => !/\bblanc\b/i.test(normalizeText(doc)));
          if (asksForSuitePhotos || promisesSuitePhotos || hasSuiteDocRequested) {
            noireSources.forEach(s => requestedDocuments.push(s.name));
          }
        } else if (policyCode === 'DATE_NOIRE_BUSY_SHOW_ONLY_BLANC') {
          // Noire está ocupada para la fecha definida -> Prohibido enviar fotos de Noire, enviar solo Blanc
          requestedDocuments = requestedDocuments.filter(doc => !/\bnoire\b/i.test(normalizeText(doc)));
          if (asksForSuitePhotos || promisesSuitePhotos || hasSuiteDocRequested) {
            blancSources.forEach(s => requestedDocuments.push(s.name));
          }
        } else if (policyCode === 'NO_DATE_SHOW_BOTH' || policyCode === 'DATE_BOTH_AVAILABLE_SHOW_BOTH') {
          // Sin fecha definida o ambas disponibles para la fecha definida -> Mostrar fotos de las dos cabañas
          if (asksForSuitePhotos || promisesSuitePhotos || hasSuiteDocRequested) {
            if (userOnlyAskedNoire) {
              noireSources.forEach(s => requestedDocuments.push(s.name));
            } else if (userOnlyAskedBlanc) {
              blancSources.forEach(s => requestedDocuments.push(s.name));
            } else {
              noireSources.forEach(s => requestedDocuments.push(s.name));
              blancSources.forEach(s => requestedDocuments.push(s.name));
            }
          }
        }
      }

      // Si el cliente pregunta por almorzar, cenar, restaurante o alimentación (y NO pidió expresamente el PDF del minibar/licores):
      // 1. No adjuntar "La_Font_Ecolodge_Menu_Habitacion.pdf" (solo se menciona en texto lo que tiene el minibar en Otras Bebidas y Snacks).
      // 2. Asegurar que se envíen los menús de los restaurantes aliados ("CARTA MENU TERRA.pdf", "Menu Domingo.pdf", "Shoppers caicedonia.pdf").
      const isExplicitRestaurantOrMeal = /\b(almorz|almuerz|cenar|cena|restaurante|restaurantes|domicilio|aliado|aliados)\b/i.test(normUserMsg);
      const isMealOrRestaurantQuery = /\b(almorz|almuerz|cenar|cena|restaurante|comida|comer|alimentaci)\b/i.test(normUserMsg);
      const isRoomOrMinibarQuery =
        /\b(minibar|licor|cerveza|vino|whisky|tequila|snack|snacks|en\s+la\s+(?:habitacion|suite|cabana)|de\s+la\s+(?:habitacion|suite|cabana)|en\s+(?:habitacion|suite|cabana))\b/i.test(normUserMsg) ||
        (/\bminibar\b/i.test(normReply) && !/\brestaurante\w*\s+aliad/i.test(normReply));

      if (isRoomOrMinibarQuery && !isExplicitRestaurantOrMeal) {
        requestedDocuments = requestedDocuments.filter(doc => !/terra|domingo|shoppers/i.test(normalizeText(doc)));
        requestedDocuments.push('La_Font_Ecolodge_Menu_Habitacion.pdf');
      } else if (isMealOrRestaurantQuery && !isRoomOrMinibarQuery) {
        requestedDocuments = requestedDocuments.filter(doc => !/menu[_\s-]*habitacion|minibar/i.test(normalizeText(doc)));
        if (/\bcaicedonia\b|\bshoppers\b/i.test(normUserMsg) && !/\bbuenavista\b|\bterra\b/i.test(normUserMsg)) {
          requestedDocuments.push('Shoppers caicedonia.pdf');
        } else {
          requestedDocuments.push('CARTA MENU TERRA.pdf', 'Menu Domingo.pdf', 'Shoppers caicedonia.pdf');
        }
      } else if (requestedDocuments.length === 0 && promisesAttachment) {
        if (/\bmascota/i.test(combinedContext)) {
          requestedDocuments.push('politicas para huespedes con mascotas');
        }
        if (/\bcancelaci/i.test(combinedContext)) {
          requestedDocuments.push('politicas de cancelacion');
        }
        if (/\bpremium\b/i.test(combinedContext)) {
          requestedDocuments.push('experiencia premium');
        }
        if (/\bminibar\b|\blicor|\bsnack|\bcerveza|\bvino|\bwhisky|\btequila/i.test(combinedContext)) {
          requestedDocuments.push('La_Font_Ecolodge_Menu_Habitacion.pdf');
        }
        if (/\bcaicedonia\b|\bshoppers\b/i.test(combinedContext)) {
          requestedDocuments.push('Shoppers caicedonia.pdf');
        } else if (/\brestaurante\b|\bcarta\b|\bmenu\b/i.test(combinedContext)) {
          requestedDocuments.push('CARTA MENU TERRA.pdf', 'Menu Domingo.pdf', 'Shoppers caicedonia.pdf');
        }
      }

      const uniqueDocs = [...new Set(requestedDocuments.map(d => String(d).trim()).filter(Boolean))];
      const sentSourceIds = new Set();

      const extractKeywords = (str) =>
        normalizeText(String(str || '').replace(/\.[^/.]+$/, ''))
          .replace(/huspedes/g, 'huespedes')
          .split(/[^a-z0-9]+/)
          .filter(w => w.length >= 4 && !['para', 'con', 'del', 'las', 'los', 'una', 'documento', 'imagen'].includes(w));

      for (const reqDocName of uniqueDocs) {
        const normTarget = normalizeText(reqDocName).replace(/huspedes/g, 'huespedes');
        const targetNoExt = normTarget.replace(/\.[^/.]+$/, '');
        const targetWords = extractKeywords(reqDocName);

        const matchedSources = aiConfig.knowledgeSources.filter(src => {
          if (src.type !== 'file') return false;
          const normName = normalizeText(src.name).replace(/huspedes/g, 'huespedes');
          const normNameNoExt = normName.replace(/\.[^/.]+$/, '');
          const normAlias = normalizeText(src.alias).replace(/huspedes/g, 'huespedes');
          const combinedSrcText = `${normName} ${normAlias}`;

          // Salvaguarda determinística: no enviar fotos/archivos de una suite ocupada cuando el cliente ya definió fecha
          if (isNoireBlancHotel && photoSuitePolicy?.hasDefinedDate) {
            if (photoSuitePolicy.policyCode === 'DATE_BLANC_BUSY_SHOW_ONLY_NOIRE' && /\bblanc\b/i.test(combinedSrcText) && !/\bnoire\b/i.test(combinedSrcText)) {
              return false;
            }
            if (photoSuitePolicy.policyCode === 'DATE_NOIRE_BUSY_SHOW_ONLY_BLANC' && /\bnoire\b/i.test(combinedSrcText) && !/\bblanc\b/i.test(combinedSrcText)) {
              return false;
            }
          }

          if (
            normName === normTarget ||
            normNameNoExt === targetNoExt ||
            normAlias === normTarget ||
            normAlias === targetNoExt ||
            normName.includes(targetNoExt) ||
            targetNoExt.includes(normNameNoExt) ||
            (normAlias && (normAlias.includes(targetNoExt) || targetNoExt.includes(normAlias)))
          ) {
            return true;
          }

          if (targetWords.length > 0) {
            const srcWords = extractKeywords(`${src.name} ${src.alias || ''}`);
            const overlap = targetWords.filter(w => srcWords.includes(w));
            if (overlap.length >= Math.min(2, targetWords.length)) {
              return true;
            }
          }
          return false;
        });

        for (const matchedSource of matchedSources) {
          if (matchedSource && !sentSourceIds.has(matchedSource.id || matchedSource.name)) {
            sentSourceIds.add(matchedSource.id || matchedSource.name);
            let fileBuffer = null;
            if (matchedSource.filePath && fs.existsSync(matchedSource.filePath)) {
              fileBuffer = fs.readFileSync(matchedSource.filePath);
            } else if (matchedSource.fileDataBase64) {
              fileBuffer = Buffer.from(matchedSource.fileDataBase64, 'base64');
              // Reconstruir en disco si no existía
              if (matchedSource.filePath) {
                try {
                  fs.mkdirSync(path.dirname(matchedSource.filePath), { recursive: true });
                  fs.writeFileSync(matchedSource.filePath, fileBuffer);
                } catch (e) {}
              }
            }

            if (fileBuffer) {
              try {
                if (typeof sendDocumentCallback === 'function') {
                  await sendDocumentCallback({
                    fileBuffer,
                    fileName: matchedSource.name,
                    mimeType: matchedSource.mimeType || 'application/pdf',
                    caption: matchedSource.alias || matchedSource.name
                  });
                } else {
                  const baileysService = require('../services/baileysService');
                  await baileysService.sendDirectDocument(branch._id, cleanFrom, {
                    fileBuffer,
                    fileName: matchedSource.name,
                    mimeType: matchedSource.mimeType || 'application/pdf',
                    caption: matchedSource.alias || matchedSource.name
                  });
                }
                console.log(`📎 [Documento RAG Enviado] "${matchedSource.name}" enviado exitosamente al cliente ${cleanFrom}.`);
              } catch (docErr) {
                console.error(`[Documento RAG] Error enviando archivo "${matchedSource.name}" a ${cleanFrom}:`, docErr.message);
              }
            }
          }
        }
      }
    }

    return cleanResponse;

  } catch (error) {
    console.error('Error procesando mensaje:', error);
    const contactPhone = branch?.phone ? ` al ${branch.phone}` : '';
    const technicalFallbackMsg = `Lo lamento, por el momento no te puedo seguir atendiendo estamos presentando problemas técnicos por favor comunícate con un agente humano${contactPhone}.`;

    if ((gateway === 'whatsapp_web' || gateway === 'baileys') && typeof replyCallback === 'function') {
      try {
        await replyCallback(technicalFallbackMsg);
        console.log(`[${gateway}] Mensaje de contingencia enviado a ${cleanFrom}: "${technicalFallbackMsg}"`);
      } catch (replyErr) {
        console.error('Error enviando mensaje de contingencia:', replyErr.message);
      }
    } else if (branch?.whatsappNumberId && branch?.accessToken) {
      try {
        await sendTextMessage(branch.whatsappNumberId, branch.accessToken, cleanFrom, technicalFallbackMsg);
        if (messageId) {
          await markAsRead(branch.whatsappNumberId, branch.accessToken, messageId);
        }
        console.log(`[MetaAPI] Mensaje de contingencia enviado a ${cleanFrom}: "${technicalFallbackMsg}"`);
      } catch (metaErr) {
        console.error('Error enviando mensaje de contingencia por Meta:', metaErr.message);
      }
    }

    // Notificar al WhatsApp del administrador (573113414361) con el diagnóstico exacto de la falla
    await notifyAdminFailure({
      branch,
      aiConfig,
      cleanFrom,
      contactName,
      messageText,
      error
    });
  }
};

/**
 * Detecta mensajes salientes manuales del administrador (fromMe) con la palabra clave "anfitrión"
 * para pausar automáticamente el bot en ese chat y registrar el saludo en el historial.
 */
const handleOutboundHostTakeover = async ({ branchId, targetNumber, lid, contactName, messageText }) => {
  try {
    if (!branchId || !messageText || typeof messageText !== 'string') return false;

    const normalizedText = messageText
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

    if (!/\banfitrion\b/.test(normalizedText)) {
      return false;
    }

    const cleanTarget = normalizePhone(targetNumber || '');
    const cleanLid = normalizePhone(lid || '');
    const candidates = Array.from(new Set([cleanTarget, cleanLid].filter(Boolean)));
    if (candidates.length === 0) return false;

    let conversation = await Conversation.findOne({
      branch: branchId,
      customerNumber: { $in: candidates }
    });

    if (!conversation) {
      conversation = new Conversation({
        branch: branchId,
        customerNumber: cleanTarget || cleanLid,
        customerName: contactName || undefined,
        messages: []
      });
    } else if (contactName && !conversation.customerName) {
      conversation.customerName = contactName;
    }

    conversation.botPausedUntil = new Date('2099-12-31T23:59:59.000Z');
    conversation.pauseReason = 'manual';
    conversation.lastInteraction = new Date();
    conversation.messages.push({
      role: 'assistant',
      content: messageText.trim(),
      timestamp: new Date()
    });

    await conversation.save();
    console.log(`⏸️ [Auto-Pausa Anfitrión] Mensaje manual del administrador a ${conversation.customerNumber} (Chat #${conversation.shortId}) contiene "anfitrión". Bot pausado manualmente.`);
    return true;
  } catch (err) {
    console.error('❌ [Auto-Pausa Anfitrión] Error procesando mensaje saliente:', err.message);
    return false;
  }
};

module.exports = { 
  handleIncomingMessage,
  handleOutboundHostTakeover,
  normalizePhone,
  isPhoneMatch,
  sendOutboundWhatsAppMessage,
  parseAdminReplyCommand,
  computeHotelCheckOutPauseDate,
  parseDirectWebReservationMessage,
  detectEnglishMessage
};
