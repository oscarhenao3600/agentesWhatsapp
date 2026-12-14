const fs = require('fs');
const path = require('path');
const Branch = require('../models/Branch');
const BranchAIConfig = require('../models/BranchAIConfig');
const Business = require('../models/Business');
const { encrypt, isEncrypted } = require('../utils/encryption');

const knowledgeFilesRoot = path.join(__dirname, '../.wwebjs_auth/knowledge_files');
if (!fs.existsSync(knowledgeFilesRoot)) {
  fs.mkdirSync(knowledgeFilesRoot, { recursive: true });
}

const sanitizeKnowledgeSources = (sources = []) => {
  return (sources || []).map(src => {
    const obj = src.toObject ? src.toObject() : { ...src };
    delete obj.fileDataBase64;
    return obj;
  });
};

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB máximo por archivo (protege RAM y microSD)
const MAX_SOURCES_PER_BRANCH = 25;
const ALLOWED_UPLOAD_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.txt', '.csv', '.md']);

const maskSecretPreview = (secret) => {
  if (!secret || typeof secret !== 'string') return '';
  const clean = secret.trim();
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
};

const sanitizeBranchForResponse = (branchDoc) => {
  if (!branchDoc) return null;
  const obj = branchDoc.toObject ? branchDoc.toObject() : { ...branchDoc };
  const hasAccessToken = Boolean(obj.accessToken && String(obj.accessToken).trim().length > 0);
  obj.hasAccessToken = hasAccessToken;
  delete obj.accessToken;
  return obj;
};

const sanitizeAIConfigForResponse = (aiConfigDoc) => {
  if (!aiConfigDoc) return null;
  const obj = aiConfigDoc.toJSON ? aiConfigDoc.toJSON() : { ...aiConfigDoc };
  const rawApiKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';
  const rawGoogleCreds = typeof obj.googleCredentialsJson === 'string' ? obj.googleCredentialsJson.trim() : '';

  obj.hasApiKey = rawApiKey.length >= 20;
  obj.apiKeyPreview = obj.hasApiKey ? maskSecretPreview(rawApiKey) : '';
  obj.apiKey = '';

  obj.hasGoogleCredentials = rawGoogleCreds.length > 0;
  obj.googleCredentialsJson = '';

  if (Array.isArray(obj.knowledgeSources)) {
    obj.knowledgeSources = sanitizeKnowledgeSources(obj.knowledgeSources);
  }
  return obj;
};

const isValidMagicBytes = (ext, buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < 4) {
    return ['.txt', '.csv', '.md'].includes(ext);
  }
  if (ext === '.pdf') return buf.subarray(0, 4).toString('ascii') === '%PDF';
  if (ext === '.png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
  if (ext === '.jpg' || ext === '.jpeg') return buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  if (ext === '.webp') return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if (['.txt', '.csv', '.md'].includes(ext)) return !buf.subarray(0, 512).includes(0x00);
  return false;
};

/**
 * Parsea peticiones multipart/form-data de forma nativa en Node.js con límite estricto de memoria
 */
const parseMultipartFile = (req) => {
  return new Promise((resolve, reject) => {
    const contentType = req.headers['content-type'] || '';
    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!boundaryMatch) {
      return resolve(null);
    }
    const boundary = `--${boundaryMatch[1] || boundaryMatch[2]}`;
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_UPLOAD_BYTES + 1024 * 1024) {
        aborted = true;
        const sizeErr = new Error('El archivo excede el tamaño máximo permitido de 10 MB.');
        sizeErr.statusCode = 413;
        return reject(sizeErr);
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const buffer = Buffer.concat(chunks);
        const boundaryBuf = Buffer.from(boundary);
        let pos = buffer.indexOf(boundaryBuf);
        while (pos !== -1) {
          const nextPos = buffer.indexOf(boundaryBuf, pos + boundaryBuf.length);
          if (nextPos === -1) break;
          const part = buffer.subarray(pos + boundaryBuf.length, nextPos);
          const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
          if (headerEnd !== -1) {
            const headerStr = part.subarray(0, headerEnd).toString('utf-8');
            const fnMatch = headerStr.match(/filename="([^"]+)"/i);
            if (fnMatch && fnMatch[1]) {
              const fileName = path.basename(fnMatch[1]);
              const ctMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);
              const mimeType = ctMatch ? ctMatch[1].trim() : 'application/pdf';
              let bodyBuf = part.subarray(headerEnd + 4);
              if (bodyBuf.length >= 2 && bodyBuf[bodyBuf.length - 2] === 13 && bodyBuf[bodyBuf.length - 1] === 10) {
                bodyBuf = bodyBuf.subarray(0, bodyBuf.length - 2);
              }
              return resolve({ fileName, mimeType, fileBuffer: bodyBuf });
            }
          }
          pos = nextPos;
        }
        resolve(null);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
};

// Auxiliar para validar que el usuario sea Admin o dueño del negocio
const validateBusinessAccess = async (user, businessId) => {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const business = await Business.findById(businessId);
  if (!business) return false;
  return business.owner.toString() === user._id.toString();
};

// Auxiliar para validar que el usuario sea Admin o dueño de la sucursal
const validateBranchAccess = async (user, branchId) => {
  if (!user) return false;
  const branch = await Branch.findById(branchId);
  if (!branch) return false;
  if (user.role === 'admin') return true;
  return validateBusinessAccess(user, branch.business);
};

exports.createBranch = async (req, res) => {
  try {
    const { businessId, name, phone, whatsappNumberId, whatsappVerifyToken, accessToken, basePrompt, businessType } = req.body;

    const hasAccess = await validateBusinessAccess(req.user, businessId);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos para crear sucursales en este negocio' });
    }

    const branch = new Branch({
      business: businessId,
      name,
      phone,
      whatsappNumberId,
      whatsappVerifyToken,
      accessToken
    });

    await branch.save();

    // Crear configuración de IA por defecto para la sucursal
    const aiConfig = new BranchAIConfig({
      branch: branch._id,
      basePrompt: basePrompt || `Eres un asistente virtual para ${name}.`,
      businessType: businessType || 'other'
    });

    await aiConfig.save();

    res.status(201).json({
      branch: sanitizeBranchForResponse(branch),
      aiConfig: sanitizeAIConfigForResponse(aiConfig)
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

exports.getBusinessBranches = async (req, res) => {
  try {
    const hasAccess = await validateBusinessAccess(req.user, req.params.businessId);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos para ver las sucursales de este negocio' });
    }

    const branches = await Branch.find({ business: req.params.businessId });
    res.json(branches.map(sanitizeBranchForResponse));
  } catch (error) {
    res.status(500).json({ message: 'Error al consultar las sucursales' });
  }
};

exports.getBranchDetails = async (req, res) => {
  try {
    const hasAccess = await validateBranchAccess(req.user, req.params.id);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos para ver esta sucursal' });
    }

    const branch = await Branch.findById(req.params.id);
    const aiConfig = await BranchAIConfig.findOne({ branch: req.params.id });
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json({
      branch: sanitizeBranchForResponse(branch),
      aiConfig: sanitizeAIConfigForResponse(aiConfig)
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener los detalles de la sucursal' });
  }
};

const ALLOWED_AI_CONFIG_FIELDS = [
  'aiProvider',
  'aiModel',
  'apiKey',
  'temperature',
  'additionalParams',
  'businessType',
  'personality',
  'menuContent',
  'basePrompt',
  'welcomeMessage',
  'branchAdminPhone',
  'postOrderPauseMinutes',
  'gatewayType',
  'testMode',
  'testPhoneNumber',
  'conciseMode',
  'maxOutputTokens',
  'calendarSyncEnabled',
  'googleCalendarId',
  'googleServiceAccountEmail',
  'googleCredentialsJson',
  'isActive'
];

exports.updateBranchAI = async (req, res) => {
  try {
    const hasAccess = await validateBranchAccess(req.user, req.params.id);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos para modificar esta sucursal' });
    }

    const updateFields = {};
    for (const key of ALLOWED_AI_CONFIG_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(req.body, key) && req.body[key] !== undefined) {
        let val = req.body[key];

        // No sobreescribir secretos almacenados si el frontend envía string vacío (porque las respuestas ya no exponen secretos en claro)
        if (key === 'apiKey') {
          if (req.body.clearApiKey === true) {
            updateFields.apiKey = '';
            continue;
          }
          if (typeof val !== 'string' || val.trim().length < 20) {
            continue;
          }
          val = !isEncrypted(val) ? encrypt(val.trim()) : val.trim();
        }

        if (key === 'googleCredentialsJson') {
          if (req.body.clearGoogleCredentials === true) {
            updateFields.googleCredentialsJson = '';
            continue;
          }
          if (typeof val !== 'string' || !val.trim()) {
            continue;
          }
          val = !isEncrypted(val) ? encrypt(val.trim()) : val.trim();
        }

        if (key === 'basePrompt') {
          if (!val || !String(val).trim()) continue;
          val = String(val).slice(0, 25000);
        }

        if (key === 'menuContent' && typeof val === 'string') {
          val = val.slice(0, 30000);
        }

        if (key === 'temperature') {
          const numTemp = Number(val);
          if (!Number.isFinite(numTemp)) continue;
          val = Math.max(0, Math.min(1.5, numTemp));
        }

        if (key === 'maxOutputTokens') {
          const numTokens = Number(val);
          if (!Number.isFinite(numTokens)) continue;
          val = Math.max(150, Math.min(2048, Math.round(numTokens)));
        }

        updateFields[key] = val;
      }
    }

    const aiConfig = await BranchAIConfig.findOneAndUpdate(
      { branch: req.params.id },
      {
        $set: updateFields,
        $setOnInsert: { branch: req.params.id }
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    if (req.body.gatewayType && ['baileys', 'whatsapp_web', 'meta'].includes(req.body.gatewayType)) {
      await Branch.findByIdAndUpdate(req.params.id, { gatewayType: req.body.gatewayType });
    }

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json(sanitizeAIConfigForResponse(aiConfig));
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

exports.testCalendarConfig = async (req, res) => {
  try {
    const branchId = req.params.id;
    const hasAccess = await validateBranchAccess(req.user, branchId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'No tienes permisos sobre esta sucursal' });
    }

    const { testCalendarConnection } = require('../services/googleCalendarService');
    let aiConfig = await BranchAIConfig.findOne({ branch: branchId });

    // Permite probar con datos enviados directamente en el body (antes de guardar) o los guardados en BD
    const testConfig = {
      googleCalendarId: req.body.googleCalendarId || aiConfig?.googleCalendarId || 'primary',
      googleCredentialsJson: req.body.googleCredentialsJson || aiConfig?.googleCredentialsJson
    };

    // Guardar automáticamente el ID y las credenciales proporcionadas en la BD de forma atómica
    const calUpdate = { calendarSyncEnabled: true };
    if (req.body.googleCalendarId) {
      calUpdate.googleCalendarId = req.body.googleCalendarId.trim();
    }
    if (req.body.googleCredentialsJson) {
      calUpdate.googleCredentialsJson = isEncrypted(req.body.googleCredentialsJson)
        ? req.body.googleCredentialsJson
        : encrypt(req.body.googleCredentialsJson);
      try {
        const parsed = JSON.parse(req.body.googleCredentialsJson);
        if (parsed.client_email) {
          calUpdate.googleServiceAccountEmail = parsed.client_email;
        }
      } catch (e) {}
    }

    await BranchAIConfig.findOneAndUpdate(
      { branch: branchId },
      { $set: calUpdate, $setOnInsert: { branch: branchId } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    if (!testConfig.googleCredentialsJson) {
      return res.status(400).json({
        success: false,
        error: 'Se guardó el ID del calendario, pero debes ingresar o cargar el archivo JSON de credenciales de la Cuenta de Servicio de Google para probar la conexión.'
      });
    }

    const result = await testCalendarConnection(testConfig);
    if (!result.success) {
      return res.status(400).json(result);
    }

    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.getAllBranches = async (req, res) => {
  try {
    let query = {};
    if (req.user.role !== 'admin') {
      const Business = require('../models/Business');
      const businesses = await Business.find({ owner: req.user._id });
      const businessIds = businesses.map(b => b._id);
      query = { business: { $in: businessIds } };
    }
    const branches = await Branch.find(query).populate('business', 'name');
    res.json(branches.map(sanitizeBranchForResponse));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.deleteBranch = async (req, res) => {
  try {
    const branchId = req.params.id;
    const branch = await Branch.findById(branchId);
    if (!branch) {
      return res.status(404).json({ message: 'Sucursal no encontrada' });
    }

    // Verificar permisos: Admin o el dueño del negocio al que pertenece la sucursal
    const Business = require('../models/Business');
    const business = await Business.findById(branch.business);
    if (!business) {
      return res.status(404).json({ message: 'Negocio no encontrado para esta sucursal' });
    }

    if (req.user.role !== 'admin' && business.owner.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'No tienes permisos para eliminar esta sucursal' });
    }

    // Si el usuario NO es admin, verificar comisiones pendientes de pago
    if (req.user.role !== 'admin') {
      const Order = require('../models/Order');
      const pendingOrders = await Order.findOne({
        branch: branchId,
        commissionStatus: 'pending'
      });

      if (pendingOrders) {
        return res.status(400).json({
          message: 'No se puede eliminar la sucursal hasta estar al día con los pagos de dicha sucursal'
        });
      }
    }

    // Eliminar configuración de IA asociada
    const BranchAIConfig = require('../models/BranchAIConfig');
    await BranchAIConfig.deleteOne({ branch: branchId });

    // Eliminar la sucursal
    await Branch.findByIdAndDelete(branchId);

    res.json({ message: 'Sucursal eliminada correctamente' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Obtener documentos y enlaces de la Base de Conocimiento (RAG) de una sucursal
// @route   GET /api/branch/:id/sources
// @access  Private
exports.getKnowledgeSources = async (req, res) => {
  try {
    const branchId = req.params.id;
    const hasAccess = await validateBranchAccess(req.user, branchId);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos sobre esta sucursal' });
    }

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const aiConfig = await BranchAIConfig.findOne({ branch: branchId });
    if (!aiConfig) {
      return res.json([]);
    }

    res.json(sanitizeKnowledgeSources(aiConfig.knowledgeSources));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Subir un documento (PDF, TXT, CSV, Imagen, etc.) a la Base de Conocimiento y habilitarlo para envío por WhatsApp
// @route   POST /api/branch/:id/upload
// @access  Private
exports.uploadKnowledgeFile = async (req, res) => {
  try {
    const branchId = req.params.id;
    const hasAccess = await validateBranchAccess(req.user, branchId);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos sobre esta sucursal' });
    }

    let { fileName, mimeType, size, fileDataBase64, alias } = req.body || {};
    let fileBuffer = null;
    let cleanBase64 = '';

    // Soportar tanto carga JSON (Base64) como multipart/form-data (FormData)
    if (fileName && fileDataBase64) {
      cleanBase64 = String(fileDataBase64).replace(/^data:[^;]+;base64,/, '');
      fileBuffer = Buffer.from(cleanBase64, 'base64');
    } else if ((req.headers['content-type'] || '').includes('multipart/form-data')) {
      const parsedMultipart = await parseMultipartFile(req);
      if (parsedMultipart && parsedMultipart.fileBuffer) {
        fileName = parsedMultipart.fileName;
        mimeType = parsedMultipart.mimeType;
        fileBuffer = parsedMultipart.fileBuffer;
        cleanBase64 = fileBuffer.toString('base64');
      }
    }

    if (!fileName || !fileBuffer) {
      return res.status(400).json({
        message: 'Debes proporcionar un archivo válido para cargar en la sucursal.'
      });
    }

    if (fileBuffer.length === 0 || fileBuffer.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({
        message: 'El archivo debe tener un tamaño válido de máximo 10 MB.'
      });
    }

    const cleanOriginalName = path.basename(String(fileName).trim());
    const fileExt = path.extname(cleanOriginalName).toLowerCase();
    if (!ALLOWED_UPLOAD_EXTENSIONS.has(fileExt)) {
      return res.status(400).json({
        message: 'Tipo de archivo no permitido. Solo se aceptan PDF, imágenes (JPG, PNG, WEBP) y texto (TXT, CSV, MD).'
      });
    }

    if (!isValidMagicBytes(fileExt, fileBuffer)) {
      return res.status(400).json({
        message: 'El contenido del archivo no coincide con su extensión declarada.'
      });
    }

    const existingConfig = await BranchAIConfig.findOne({ branch: branchId }).select('knowledgeSources');
    if (existingConfig && Array.isArray(existingConfig.knowledgeSources) && existingConfig.knowledgeSources.length >= MAX_SOURCES_PER_BRANCH) {
      return res.status(400).json({
        message: `Has alcanzado el límite máximo de ${MAX_SOURCES_PER_BRANCH} documentos/enlaces por sucursal.`
      });
    }

    const branchFolder = path.resolve(knowledgeFilesRoot, branchId.toString());
    if (!branchFolder.startsWith(path.resolve(knowledgeFilesRoot) + path.sep)) {
      return res.status(400).json({ message: 'Identificador de sucursal inválido.' });
    }
    if (!fs.existsSync(branchFolder)) {
      fs.mkdirSync(branchFolder, { recursive: true });
    }

    const safeFileName = cleanOriginalName.replace(/[^a-zA-Z0-9._\-\u00C0-\u017F ]/g, '_');
    const sourceId = `doc-${Date.now()}`;
    const storedFileName = `${sourceId}_${safeFileName}`;
    const fullFilePath = path.resolve(branchFolder, storedFileName);
    if (!fullFilePath.startsWith(branchFolder + path.sep)) {
      return res.status(400).json({ message: 'Nombre de archivo inválido.' });
    }

    fs.writeFileSync(fullFilePath, fileBuffer);

    // Si es un archivo de texto plano (.txt, .csv, .md), extraer su contenido para inyectarlo también al contexto RAG
    let extractedText = '';
    const lowerName = safeFileName.toLowerCase();
    if (
      (mimeType && (mimeType.includes('text/') || mimeType.includes('csv') || mimeType.includes('json'))) ||
      lowerName.endsWith('.txt') ||
      lowerName.endsWith('.csv') ||
      lowerName.endsWith('.md')
    ) {
      extractedText = fileBuffer.toString('utf-8').substring(0, 15000);
    }

    let aiConfig = await BranchAIConfig.findOne({ branch: branchId });
    if (!aiConfig) {
      aiConfig = new BranchAIConfig({
        branch: branchId,
        basePrompt: 'Eres un asistente virtual amable.'
      });
    }

    // Sanear y vaciar Base64 de fuentes previas para liberar espacio del límite estricto de 16MB de MongoDB
    if (Array.isArray(aiConfig.knowledgeSources)) {
      for (const s of aiConfig.knowledgeSources) {
        if (s.fileDataBase64) {
          if (s.filePath && !fs.existsSync(s.filePath)) {
            try {
              fs.mkdirSync(path.dirname(s.filePath), { recursive: true });
              fs.writeFileSync(s.filePath, Buffer.from(s.fileDataBase64, 'base64'));
            } catch (e) {}
          }
          s.fileDataBase64 = ''; // Desinflar BSON de Mongo
        }
      }
    }

    const readableSize = size || `${(fileBuffer.length / (1024 * 1024)).toFixed(2)} MB`;
    const newSource = {
      id: sourceId,
      type: 'file',
      name: fileName.trim(),
      alias: (alias || fileName.replace(/\.[^/.]+$/, '')).trim(),
      mimeType: mimeType || (lowerName.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream'),
      size: readableSize,
      filePath: fullFilePath,
      fileDataBase64: '', // El archivo reside físicamente en disco (filePath); NO guardamos Base64 en Mongo para evitar exceder los 16MB
      extractedText: (extractedText || '').substring(0, 15000),
      status: 'active',
      uploadedAt: new Date()
    };

    // Si ya había un documento con exactamente el mismo nombre, reemplazarlo para evitar duplicados confusos
    aiConfig.knowledgeSources = (aiConfig.knowledgeSources || []).filter(
      s => !(s.type === 'file' && s.name.toLowerCase() === fileName.trim().toLowerCase())
    );
    aiConfig.knowledgeSources.push(newSource);

    try {
      await aiConfig.save();
    } catch (saveErr) {
      // Si el documento en MongoDB aún supera los 16MB por fuentes antiguas, forzar vaciado atómico vía MongoDB nativo
      if (saveErr.message && saveErr.message.includes('BSONObj size')) {
        console.warn('[KnowledgeUpload] Documento BSON al límite de 16MB. Vaciando strings de Base64 atómicamente...');
        await BranchAIConfig.collection.updateOne(
          { branch: aiConfig.branch },
          { $set: { "knowledgeSources.$[].fileDataBase64": "" } }
        );
        // Reintentar guardar tras vaciar
        aiConfig = await BranchAIConfig.findOne({ branch: branchId });
        aiConfig.knowledgeSources = (aiConfig.knowledgeSources || []).filter(
          s => !(s.type === 'file' && s.name.toLowerCase() === fileName.trim().toLowerCase())
        );
        aiConfig.knowledgeSources.push(newSource);
        await aiConfig.save();
      } else {
        throw saveErr;
      }
    }

    const responseItem = { ...newSource };
    delete responseItem.fileDataBase64;

    res.status(201).json(responseItem);
  } catch (error) {
    console.error('[KnowledgeUpload] Error guardando documento:', error);
    const status = error.statusCode || 500;
    res.status(status).json({ message: status === 413 ? error.message : 'Error al guardar el documento' });
  }
};

// @desc    Añadir una URL a la Base de Conocimiento (RAG)
// @route   POST /api/branch/:id/url
// @access  Private
exports.addKnowledgeUrl = async (req, res) => {
  try {
    const branchId = req.params.id;
    const hasAccess = await validateBranchAccess(req.user, branchId);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos sobre esta sucursal' });
    }

    const { url, alias } = req.body || {};
    if (!url || !url.trim()) {
      return res.status(400).json({ message: 'La URL es obligatoria' });
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(url.trim());
    } catch {
      return res.status(400).json({ message: 'La URL proporcionada no tiene un formato válido.' });
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return res.status(400).json({ message: 'Solo se permiten enlaces con protocolo http:// o https://.' });
    }

    let aiConfig = await BranchAIConfig.findOne({ branch: branchId });
    if (!aiConfig) {
      aiConfig = new BranchAIConfig({
        branch: branchId,
        basePrompt: 'Eres un asistente virtual amable.'
      });
    }

    const sourceId = `url-${Date.now()}`;
    const newSource = {
      id: sourceId,
      type: 'url',
      name: url.trim(),
      alias: (alias || url).trim(),
      mimeType: 'text/uri-list',
      size: 'Enlace Web',
      status: 'active',
      uploadedAt: new Date()
    };

    aiConfig.knowledgeSources.push(newSource);
    await aiConfig.save();

    res.status(201).json(newSource);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Eliminar un documento o enlace de la Base de Conocimiento (RAG)
// @route   DELETE /api/branch/:id/sources/:sourceId
// @access  Private
exports.deleteKnowledgeSource = async (req, res) => {
  try {
    const { id: branchId, sourceId } = req.params;
    const hasAccess = await validateBranchAccess(req.user, branchId);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos sobre esta sucursal' });
    }

    const aiConfig = await BranchAIConfig.findOne({ branch: branchId });
    if (!aiConfig) {
      return res.status(404).json({ message: 'Configuración no encontrada' });
    }

    const target = (aiConfig.knowledgeSources || []).find(s => s.id === sourceId);
    if (target && target.filePath && fs.existsSync(target.filePath)) {
      try {
        fs.unlinkSync(target.filePath);
      } catch (unlinkErr) {
        console.warn('[KnowledgeDelete] No se pudo borrar archivo físico:', unlinkErr.message);
      }
    }

    aiConfig.knowledgeSources = (aiConfig.knowledgeSources || []).filter(s => s.id !== sourceId);
    await aiConfig.save();

    res.json({ success: true, sources: sanitizeKnowledgeSources(aiConfig.knowledgeSources) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Limpia los campos Base64 persistidos en MongoDB para mantener los documentos por debajo del límite de 16MB
exports.cleanupKnowledgeSourcesBase64 = async () => {
  try {
    const configs = await BranchAIConfig.find({
      'knowledgeSources.fileDataBase64': { $exists: true, $ne: '' }
    });

    for (const config of configs) {
      if (Array.isArray(config.knowledgeSources)) {
        for (const src of config.knowledgeSources) {
          if (src.fileDataBase64 && src.filePath && !fs.existsSync(src.filePath)) {
            try {
              fs.mkdirSync(path.dirname(src.filePath), { recursive: true });
              fs.writeFileSync(src.filePath, Buffer.from(src.fileDataBase64, 'base64'));
            } catch (e) {}
          }
        }
      }
      // Vaciar atómicamente en MongoDB para desinflar el BSON de inmediato
      await BranchAIConfig.collection.updateOne(
        { _id: config._id },
        { $set: { "knowledgeSources.$[].fileDataBase64": "" } }
      );
      console.log(`🧹 [KnowledgeMaintenance] Documento BranchAIConfig (${config._id}) desinflado en MongoDB exitosamente.`);
    }
  } catch (err) {
    console.warn('[KnowledgeMaintenance] Error en mantenimiento de documentos Base64:', err.message);
  }
};
