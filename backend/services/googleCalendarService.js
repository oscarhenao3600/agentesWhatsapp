const { google } = require('googleapis');

/**
 * Parsea y valida las credenciales de la Cuenta de Servicio de Google (Service Account)
 */
const parseServiceAccountCredentials = (rawJson) => {
  if (!rawJson) {
    throw new Error('No se han proporcionado credenciales de Google Service Account.');
  }

  let creds;
  if (typeof rawJson === 'object' && rawJson !== null) {
    creds = rawJson;
  } else if (typeof rawJson === 'string') {
    try {
      creds = JSON.parse(rawJson);
    } catch (err) {
      throw new Error('El formato de las credenciales no es un JSON válido.');
    }
  } else {
    throw new Error('Tipo de credenciales inválido.');
  }

  if (!creds.client_email || !creds.private_key) {
    throw new Error('El JSON de credenciales debe contener "client_email" y "private_key".');
  }

  // Normalizar la clave privada (reemplazar \\n literales por saltos de línea reales si existen)
  let privateKey = creds.private_key;
  if (privateKey.includes('\\n')) {
    privateKey = privateKey.replace(/\\n/g, '\n');
  }

  return {
    client_email: creds.client_email,
    private_key: privateKey,
    project_id: creds.project_id || ''
  };
};

/**
 * Obtiene el cliente autenticado de Google Calendar
 */
const getCalendarClient = (aiConfig) => {
  if (!aiConfig || !aiConfig.googleCredentialsJson) {
    throw new Error('No hay credenciales de Google Calendar configuradas en esta sucursal.');
  }

  const creds = parseServiceAccountCredentials(aiConfig.googleCredentialsJson);

  const auth = new google.auth.JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes: [
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/calendar.events'
    ]
  });

  const calendar = google.calendar({ version: 'v3', auth });
  const calendarId = (aiConfig.googleCalendarId && aiConfig.googleCalendarId.trim()) 
    ? aiConfig.googleCalendarId.trim() 
    : 'primary';

  return {
    calendar,
    calendarId,
    serviceAccountEmail: creds.client_email,
    projectId: creds.project_id
  };
};

/**
 * Prueba la conexión con Google Calendar y valida que el calendario sea accesible
 */
const testCalendarConnection = async (aiConfig) => {
  try {
    const { calendar, calendarId, serviceAccountEmail } = getCalendarClient(aiConfig);

    // Consultar información básica del calendario para verificar permisos
    const res = await calendar.calendars.get({
      calendarId: calendarId
    });

    return {
      success: true,
      calendarId: calendarId,
      summary: res.data.summary || calendarId,
      timeZone: res.data.timeZone || 'UTC',
      serviceAccountEmail: serviceAccountEmail,
      message: `Conexión exitosa con el calendario "${res.data.summary || calendarId}".`
    };
  } catch (error) {
    console.error('[GoogleCalendar] Error probando conexión:', error.message);

    let friendlyMessage = error.message;
    if (error.code === 404 || (error.message && error.message.includes('Not Found'))) {
      friendlyMessage = 'Calendario no encontrado. Verifica el ID del calendario y asegúrate de haber compartido el calendario con el correo de la cuenta de servicio.';
    } else if (error.code === 403 || (error.message && error.message.includes('Forbidden'))) {
      friendlyMessage = 'Permiso denegado. Debes compartir tu calendario de Google con el correo de la cuenta de servicio y asignarle el permiso de "Hacer cambios en eventos".';
    } else if (error.message && error.message.includes('invalid_grant')) {
      friendlyMessage = 'Credenciales no válidas o clave privada incorrecta. Por favor descarga nuevamente el archivo JSON de la cuenta de servicio.';
    }

    return {
      success: false,
      error: friendlyMessage,
      details: error.message
    };
  }
};

const BOGOTA_TZ = 'America/Bogota';

const MONTH_NAME_MAP = {
  enero: 1, ene: 1, january: 1, jan: 1, janvier: 1,
  febrero: 2, feb: 2, february: 2, fevrier: 2, février: 2,
  marzo: 3, mar: 3, march: 3, mars: 3,
  abril: 4, abr: 4, april: 4, apr: 4, avril: 4,
  mayo: 5, may: 5, mai: 5,
  junio: 6, jun: 6, june: 6, juin: 6,
  julio: 7, jul: 7, july: 7, juillet: 7,
  agosto: 8, ago: 8, august: 8, aug: 8, aout: 8, août: 8,
  septiembre: 9, setiembre: 9, sep: 9, sept: 9, september: 9, septembre: 9,
  octubre: 10, oct: 10, october: 10, octobre: 10,
  noviembre: 11, nov: 11, november: 11, novembre: 11,
  diciembre: 12, dic: 12, december: 12, dec: 12, decembre: 12, décembre: 12
};

/**
 * Convierte una fecha o ISO string a YYYY-MM-DD en zona horaria America/Bogota sin desfase UTC
 */
const toBogotaDateStr = (val) => {
  if (!val) return '';
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }
  const d = new Date(str);
  if (isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BOGOTA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
};

/**
 * Suma o resta días a una fecha YYYY-MM-DD de forma segura (sin desfase de zona horaria)
 */
const addDaysToDateStr = (ymd, days) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
};

/**
 * Formatea YYYY-MM-DD en texto legible en español (ej: "sábado 7 de noviembre de 2026 (2026-11-07)")
 */
const formatHumanDateEs = (ymd) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const human = new Intl.DateTimeFormat('es-CO', {
    timeZone: 'UTC',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(dt);
  return `${human} (${ymd})`;
};

/**
 * Normaliza texto para comparaciones tolerantes a tildes y mayúsculas
 */
const normalizeMatchText = (value = '') =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

/**
 * Extrae únicamente dígitos de un teléfono y conserva los últimos 10 dígitos para comparación
 */
const normalizePhoneDigits = (value = '') => {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return { full: '', last10: '' };
  return {
    full: digits,
    last10: digits.length >= 10 ? digits.slice(-10) : digits
  };
};

/**
 * Detecta si un evento corresponde a una reserva aplazada (ej. "APLAZAMIENTO francy escobar...")
 */
const isPostponementEvent = (summary = '', description = '') => {
  const combined = normalizeMatchText(`${summary || ''} ${description || ''}`);
  if (!combined) return false;
  return /\b(aplazamiento|aplazad[oa]s?|reprogramaci[oó]n|postergad[oa]s?)\b/i.test(combined);
};

/**
 * Detecta si el resumen de un evento es una nota operativa interna (deuda, masaje, decoración, transporte, mascota, aplazamiento)
 * o un día festivo / recordatorio de calendario que NO representa una reserva de habitación.
 */
const isAuxiliaryCalendarNote = (summary = '') => {
  const s = normalizeMatchText(summary);
  if (!s) return false;
  if (isPostponementEvent(s)) return true;
  if (/\bdebe\b|\bdeco\b|\bdecor|\bmasaje|\brelajante|\btransporte|\bmascota|\bcortesia|\bsaldo\b|\babono\b|\bpagar\b|\bpago\s+pendiente|\btransferencia\b/i.test(s)) {
    return true;
  }
  // Festivos y conmemoraciones en Google Calendar (ej. Año Viejo, Año Nuevo, Navidad, Noche Buena, Velitas, Reyes, etc.)
  if (/\b(ano viejo|ano nuevo|navidad|noche\s*buena|velitas|inmaculada|reyes|festivo|feriado|semana santa|jueves santo|viernes santo|domingo de ramos|pascua|independencia|batalla de boyaca|dia del trabajo|dia de la raza|todos los santos|asuncion|corpus christi|sagrado corazon|ascension|san jose|san pedro|dia de los|dia de las|dia de la|dia del)\b/i.test(s)) {
    return true;
  }
  return false;
};

/**
 * Identifica a qué suite/cabaña corresponde un evento (ej. Noire, Blanc)
 * Revisa primero el título (summary) y como respaldo la descripción (description).
 */
const detectEventSuite = (summary = '', description = '') => {
  const checkText = (txt) => {
    const s = normalizeMatchText(txt);
    const hasNoire = /\bnoire?\b/i.test(s);
    const hasBlanc = /\bblanc[ao]?\b/i.test(s);
    if (hasNoire && hasBlanc) return ['Noire', 'Blanc'];
    if (hasNoire) return ['Noire'];
    if (hasBlanc) return ['Blanc'];
    return null;
  };
  return checkText(summary) || checkText(description) || ['General'];
};

/**
 * Detecta si un evento sin nombre explícito de suite corresponde a un bloqueo total real del hotel
 */
const isExplicitFullHotelBlock = (summary = '') => {
  const s = normalizeMatchText(summary);
  if (!s) return false;
  return /\b(ambas suites|hotel cerrado|cerrado|bloqueo total|bloqueado|mantenimiento general|todas las suites)\b/i.test(s);
};

/**
 * Calcula la fecha del Domingo de Pascua para un año dado (Algoritmo de Butcher/Meeus)
 */
const getEasterSundayYmd = (year) => {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

/**
 * Traslada una fecha YYYY-MM-DD al lunes siguiente si no cae en lunes (Ley Emiliani - Colombia)
 */
const moveToNextMondayYmd = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dow = dt.getUTCDay(); // 0=Dom, 1=Lun, ..., 6=Sab
  if (dow === 1) return ymd;
  const daysToAdd = dow === 0 ? 1 : (8 - dow);
  return addDaysToDateStr(ymd, daysToAdd);
};

/**
 * Obtiene el conjunto de días festivos oficiales en Colombia para un año dado
 */
const getColombianHolidaysForYear = (year) => {
  const y = String(year).padStart(4, '0');
  const holidays = new Set([
    `${y}-01-01`, // Año Nuevo
    `${y}-05-01`, // Día del Trabajo
    `${y}-07-20`, // Día de la Independencia
    `${y}-08-07`, // Batalla de Boyacá
    `${y}-12-08`, // Inmaculada Concepción
    `${y}-12-25`  // Navidad
  ]);

  // Festivos trasladables al lunes (Ley Emiliani)
  const emilianiFixed = [
    `${y}-01-06`, // Reyes Magos
    `${y}-03-19`, // San José
    `${y}-06-29`, // San Pedro y San Pablo
    `${y}-08-15`, // Asunción de la Virgen
    `${y}-10-12`, // Día de la Raza
    `${y}-11-01`, // Todos los Santos
    `${y}-11-11`  // Independencia de Cartagena
  ];
  emilianiFixed.forEach(dt => holidays.add(moveToNextMondayYmd(dt)));

  // Festivos basados en Pascua
  const easterYmd = getEasterSundayYmd(year);
  holidays.add(addDaysToDateStr(easterYmd, -3)); // Jueves Santo
  holidays.add(addDaysToDateStr(easterYmd, -2)); // Viernes Santo
  holidays.add(addDaysToDateStr(easterYmd, 43)); // Ascensión del Señor (Lunes)
  holidays.add(addDaysToDateStr(easterYmd, 64)); // Corpus Christi (Lunes)
  holidays.add(addDaysToDateStr(easterYmd, 71)); // Sagrado Corazón de Jesús (Lunes)

  return holidays;
};

/**
 * Determina si una fecha YYYY-MM-DD es festivo en Colombia
 */
const isColombianHoliday = (ymd) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const year = Number(ymd.slice(0, 4));
  return getColombianHolidaysForYear(year).has(ymd);
};

/**
 * Calcula la tarifa oficial por noche para La Font Ecolodge (Suites Noire y Blanc)
 * REGLA ESTRICTA DE TARIFAS Y FESTIVOS EN COLOMBIA:
 * - Experiencia Premium Fin de Semana / Festivos ($750.000 COP para 2 adultos, + $200.000 COP persona adicional = $950.000 COP para 3 personas):
 *   Aplica para noches de Vie–Sáb, Sáb–Dom, Dom–Lun festivo, y cualquier noche víspera de día festivo en Colombia (ej. 31 dic–1 ene Año Nuevo, 24–25 dic Navidad, Jueves/Viernes Santo, etc.).
 * - Tarifa Estándar ($550.000 COP para 2 adultos, + $150.000 COP persona adicional = $700.000 COP para 3 personas):
 *   Aplica para todos los demás días (Dom–Lun NO festivo, Lun–Mar, Mar–Mié, Mié–Jue, Jue–Vie cuando el día siguiente NO es festivo en Colombia).
 */
const getNoireBlancNightRateInfo = (ymd) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dow = dt.getUTCDay(); // 0=Dom, 1=Lun, 2=Mar, 3=Mie, 4=Jue, 5=Vie, 6=Sab
  const nextDayYmd = addDaysToDateStr(ymd, 1);
  const isNextDayHoliday = isColombianHoliday(nextDayYmd);
  const isNextMondayHoliday = dow === 0 && isNextDayHoliday;
  const isPremiumNight = dow === 5 || dow === 6 || isNextDayHoliday;

  if (isPremiumNight) {
    let reason = 'Noche víspera de festivo en Colombia';
    if (dow === 5) reason = 'Noche de Viernes (Vie–Sáb)';
    else if (dow === 6) reason = 'Noche de Sábado (Sáb–Dom)';
    else if (isNextMondayHoliday) reason = 'Noche de Domingo con Lunes Festivo (Dom–Lun festivo)';
    return {
      priceCop: 750000,
      extraPersonCop: 200000,
      totalThreeGuestsCop: 950000,
      formattedPrice: '$750.000 COP',
      formattedExtraPerson: '$200.000 COP',
      planName: 'tarifa de Experiencia Premium Fin de Semana',
      reason,
      checkOutInfo: 'Check-out estándar 12:00 m. | Incluye late check-out exclusivo Experiencia Premium hasta la 1:30 p. m.',
      summaryText: `💰 TARIFA OFICIAL DE ESTA NOCHE (2 adultos): a un valor de $750.000 COP por suite (${reason} - tarifa de Experiencia Premium Fin de Semana para 2 adultos con desayuno y late check-out hasta la 1:30 p. m.)`
    };
  }

  return {
    priceCop: 550000,
    extraPersonCop: 150000,
    totalThreeGuestsCop: 700000,
    formattedPrice: '$550.000 COP',
    formattedExtraPerson: '$150.000 COP',
    planName: 'tarifa Estándar',
    reason: 'Noche entre domingo y jueves (día siguiente NO festivo en Colombia)',
    checkOutInfo: 'Check-out a las 12:00 m.',
    summaryText: `💰 TARIFA OFICIAL DE ESTA NOCHE (2 adultos): a un valor de $550.000 COP por suite (tarifa Estándar para 2 adultos con desayuno incluido y check-out a las 12:00 m.)`
  };
};

/**
 * Extrae las fechas (YYYY-MM-DD) por las que el usuario está consultando en su mensaje o historial reciente
 */
const extractQueriedDatesFromText = (text = '', referenceDate = new Date()) => {
  if (!text) return [];
  const monthNamesPatternEarly = Object.keys(MONTH_NAME_MAP).join('|');
  const norm = String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Normalizar "primero" / "1ro" / "1°" cuando actúa como día del mes (ej. "al primero", "el primero", "primero de enero")
    .replace(/\b(al|del|el|este|para\s+el|para\s+este|hasta\s+el|entre\s+el|noche\s+del)\s+(?:primero|1ro|1°|1º)\b/gi, '$1 1')
    .replace(new RegExp(`\\b(?:primero|1ro|1°|1º)\\s+(?:de\\s+)?(${monthNamesPatternEarly})\\b`, 'gi'), '1 de $1');

  const refYmd = toBogotaDateStr(referenceDate) || new Date().toISOString().slice(0, 10);
  const [refYear, refMonth, refDay] = refYmd.split('-').map(Number);
  const refUtcDate = new Date(Date.UTC(refYear, refMonth - 1, refDay, 12, 0, 0));
  const refDow = refUtcDate.getUTCDay(); // 0=Dom..6=Sab
  const foundDates = new Set();

  // 0. Expresiones relativas: "hoy", "esta noche", "mañana", "pasado mañana", "este fin de semana" y días de la semana
  if (/\b(hoy|esta\s+noche|tonight|today|ahora)\b/i.test(norm)) {
    foundDates.add(refYmd);
  }
  if (/\b(pasado\s+manana|day\s+after\s+tomorrow)\b/i.test(norm)) {
    foundDates.add(addDaysToDateStr(refYmd, 2));
  } else if (/\b(manana|tomorrow)\b/i.test(norm)) {
    foundDates.add(addDaysToDateStr(refYmd, 1));
  }
  if (/\b(proximo|siguiente|otro)\s+fin\s+de\s+semana\b/i.test(norm)) {
    const daysUntilFri = ((5 - refDow + 7) % 7) + 7;
    const friYmd = addDaysToDateStr(refYmd, daysUntilFri);
    const satYmd = addDaysToDateStr(friYmd, 1);
    const sunYmd = addDaysToDateStr(friYmd, 2);
    foundDates.add(friYmd);
    foundDates.add(satYmd);
    if (isColombianHoliday(addDaysToDateStr(sunYmd, 1))) {
      foundDates.add(sunYmd);
    }
  } else if (/\b(fin\s+de\s+semana|finde|weekend)\b/i.test(norm)) {
    const daysUntilFri = (5 - refDow + 7) % 7;
    const friYmd = addDaysToDateStr(refYmd, daysUntilFri);
    const satYmd = addDaysToDateStr(friYmd, 1);
    const sunYmd = addDaysToDateStr(friYmd, 2);
    foundDates.add(friYmd);
    foundDates.add(satYmd);
    if (isColombianHoliday(addDaysToDateStr(sunYmd, 1))) {
      foundDates.add(sunYmd);
    }
  }

  const weekdayMap = {
    domingo: 0, sunday: 0,dimanche: 0,
    lunes: 1, monday: 1, lundi: 1,
    martes: 2, tuesday: 2, mardi: 2,
    miercoles: 3, wednesday: 3, mercredi: 3,
    jueves: 4, thursday: 4, jeudi: 4,
    viernes: 5, friday: 5, vendredi: 5,
    sabado: 6, saturday: 6, samedi: 6
  };
  for (const [dayName, targetDow] of Object.entries(weekdayMap)) {
    // No sumar el día de la semana relativo si viene acompañado de una fecha explícita (ej. "domingo 3 de enero", "viernes 15")
    const dayRegex = new RegExp(`\\b${dayName}\\b(?!\\s+(?:el\\s+|dia\\s+)?\\d{1,2}\\b)`, 'i');
    if (dayRegex.test(norm)) {
      const delta = (targetDow - refDow + 7) % 7;
      foundDates.add(addDaysToDateStr(refYmd, delta));
    }
  }

  const resolveYear = (monthNum, explicitYear) => {
    if (explicitYear) {
      return explicitYear < 100 ? 2000 + explicitYear : explicitYear;
    }
    // Si el mes consultado ya pasó en el año actual, asumir próximo año; de lo contrario año actual
    if (monthNum < refMonth) {
      return refYear + 1;
    }
    return refYear;
  };

  const addSafeYmd = (year, month, day) => {
    if (month < 1 || month > 12 || day < 1 || day > 31) return;
    const yStr = String(year).padStart(4, '0');
    const mStr = String(month).padStart(2, '0');
    const dStr = String(day).padStart(2, '0');
    foundDates.add(`${yStr}-${mStr}-${dStr}`);
  };

  // 1. Formato ISO YYYY-MM-DD
  for (const m of norm.matchAll(/\b(20\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/g)) {
    addSafeYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // 2. Rangos con nombre de mes:
  //    a) Mismo mes: "del 7 al 9 de noviembre", "7 y 8 de noviembre"
  //    b) Cruce de mes con un solo mes al final: "del 30 al 1 de enero", "del 28 al 2 de marzo"
  const monthNamesPattern = Object.keys(MONTH_NAME_MAP).join('|');
  const rangeRegex = new RegExp(`\\b(\\d{1,2})\\s*(?:al|a|y|hasta(?:\\s+el)?|-)\\s*(?:el\\s+|dia\\s+)?(\\d{1,2})\\s*(?:de\\s+|d[e']\\s*)?(${monthNamesPattern})(?:\\s*(?:de|del)?\\s*(20\\d{2}))?\\b`, 'gi');
  for (const m of norm.matchAll(rangeRegex)) {
    const d1 = Number(m[1]);
    const d2 = Number(m[2]);
    const monthNum = MONTH_NAME_MAP[m[3]];
    const year = resolveYear(monthNum, m[4] ? Number(m[4]) : null);
    if (monthNum && d1 >= 1 && d1 <= 31 && d2 >= 1 && d2 <= 31) {
      if (d2 >= d1 && (d2 - d1) <= 15) {
        for (let d = d1; d <= d2; d++) {
          addSafeYmd(year, monthNum, d);
        }
      } else if (d1 > d2) {
        // Cruce de mes (ej. "del 30 al 1 de enero" -> 30 y 31 de diciembre + 1 de enero)
        const prevMonth = monthNum === 1 ? 12 : monthNum - 1;
        const prevYear = monthNum === 1 ? year - 1 : year;
        const startYmd = `${String(prevYear).padStart(4, '0')}-${String(prevMonth).padStart(2, '0')}-${String(d1).padStart(2, '0')}`;
        const endYmd = `${String(year).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}-${String(d2).padStart(2, '0')}`;
        let cursor = startYmd;
        let guard = 0;
        while (cursor <= endYmd && guard <= 15) {
          foundDates.add(cursor);
          cursor = addDaysToDateStr(cursor, 1);
          guard++;
        }
      }
    }
  }

  // 2b. Rangos explícitos entre dos meses: "del 30 de diciembre al 1 de enero", "30 dic al 2 ene"
  const crossMonthRangeRegex = new RegExp(
    `\\b(\\d{1,2})\\s*(?:de\\s+|d[e']\\s*|\\s)\\s*(${monthNamesPattern})(?:\\s*(?:de|del)?\\s*(20\\d{2}))?\\s*(?:al|a|hasta(?:\\s+el)?|-)\\s*(?:el\\s+)?(\\d{1,2})\\s*(?:de\\s+|d[e']\\s*|\\s)\\s*(${monthNamesPattern})(?:\\s*(?:de|del)?\\s*(20\\d{2}))?\\b`,
    'gi'
  );
  for (const m of norm.matchAll(crossMonthRangeRegex)) {
    const d1 = Number(m[1]);
    const m1 = MONTH_NAME_MAP[m[2]];
    const y1 = resolveYear(m1, m[3] ? Number(m[3]) : null);
    const d2 = Number(m[4]);
    const m2 = MONTH_NAME_MAP[m[5]];
    let y2 = resolveYear(m2, m[6] ? Number(m[6]) : null);
    if (m1 && m2) {
      if (y2 < y1 || (y2 === y1 && m2 < m1)) y2 = y1 + 1;
      const startYmd = `${String(y1).padStart(4, '0')}-${String(m1).padStart(2, '0')}-${String(d1).padStart(2, '0')}`;
      const endYmd = `${String(y2).padStart(4, '0')}-${String(m2).padStart(2, '0')}-${String(d2).padStart(2, '0')}`;
      let cursor = startYmd;
      let guard = 0;
      while (cursor <= endYmd && guard <= 15) {
        foundDates.add(cursor);
        cursor = addDaysToDateStr(cursor, 1);
        guard++;
      }
    }
  }

  // 3. Día + Mes: "7 de noviembre", "07 nov", "7 noviembre 2026"
  const dayMonthRegex = new RegExp(`\\b(\\d{1,2})\\s*(?:de\\s+|d[e']\\s*|\\/|-|\\s)\\s*(${monthNamesPattern})(?:\\s*(?:de|del|,)?\\s*(20\\d{2}))?\\b`, 'gi');
  for (const m of norm.matchAll(dayMonthRegex)) {
    const day = Number(m[1]);
    const monthNum = MONTH_NAME_MAP[m[2]];
    const year = resolveYear(monthNum, m[3] ? Number(m[3]) : null);
    if (monthNum) addSafeYmd(year, monthNum, day);
  }

  // 4. Mes + Día: "noviembre 7", "november 7th"
  const monthDayRegex = new RegExp(`\\b(${monthNamesPattern})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*(?:de|del|,)?\\s*(20\\d{2}))?\\b`, 'gi');
  for (const m of norm.matchAll(monthDayRegex)) {
    const monthNum = MONTH_NAME_MAP[m[1]];
    const day = Number(m[2]);
    const year = resolveYear(monthNum, m[3] ? Number(m[3]) : null);
    if (monthNum) addSafeYmd(year, monthNum, day);
  }

  // 5. Formato numérico DD/MM/YYYY o DD/MM
  for (const m of norm.matchAll(/\b(0?[1-9]|[12]\d|3[01])[\/\-](0?[1-9]|1[0-2])(?:[\/\-](20\d{2}|\d{2}))?\b/g)) {
    const day = Number(m[1]);
    const monthNum = Number(m[2]);
    const year = resolveYear(monthNum, m[3] ? Number(m[3]) : null);
    addSafeYmd(year, monthNum, day);
  }

  // 6. Rangos de días sin mes explícito (ej. "del 5 al 6", "para este 31 al primero", "este 30 al 1", "el 31 al 1", "para el 5 y 6")
  // Si el día inicial es menor al día actual, se asume el próximo mes; de lo contrario el mes actual.
  const dayOnlyRangeRegex = new RegExp(
    `\\b(?:del(?:\\s+dia)?|desde\\s+el|para\\s+(?:el|este)(?:\\s+dia)?|este(?:\\s+dia)?|entre\\s+el|noches?\\s+del|el(?:\\s+dia)?)\\s+(\\d{1,2})\\s*(?:al|a|y|hasta(?:\\s+el)?|-)\\s*(?:dia\\s+|el\\s+)?(\\d{1,2})\\b(?!\\s*(?:de\\s+|d[e']\\s*)?(?:${monthNamesPattern})|\\s*[\\/\\-]|\\s*(?:personas?|adultos?|huespedes?|noches?|dias?|pm|am|horas?|cop|\\$|%))`,
    'gi'
  );
  for (const m of norm.matchAll(dayOnlyRangeRegex)) {
    const d1 = Number(m[1]);
    const d2 = Number(m[2]);
    if (d1 >= 1 && d1 <= 31 && d2 >= 1 && d2 <= 31) {
      let targetMonth = refMonth;
      let targetYear = refYear;
      if (d1 < refDay) {
        targetMonth = refMonth === 12 ? 1 : refMonth + 1;
        targetYear = refMonth === 12 ? refYear + 1 : refYear;
      }
      if (d2 >= d1 && (d2 - d1) <= 15) {
        for (let d = d1; d <= d2; d++) {
          addSafeYmd(targetYear, targetMonth, d);
        }
      } else if (d1 > d2) {
        // Cruce de mes sin nombre de mes (ej. "del 30 al 1")
        const nextMonth = targetMonth === 12 ? 1 : targetMonth + 1;
        const nextYear = targetMonth === 12 ? targetYear + 1 : targetYear;
        const startYmd = `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(d1).padStart(2, '0')}`;
        const endYmd = `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-${String(d2).padStart(2, '0')}`;
        let cursor = startYmd;
        let guard = 0;
        while (cursor <= endYmd && guard <= 15) {
          foundDates.add(cursor);
          cursor = addDaysToDateStr(cursor, 1);
          guard++;
        }
      }
    }
  }

  // 7. Día único sin mes explícito (ej. "para el 3", "para este 31", "este 31", "el primero", "disponibilidad el 31?")
  if (foundDates.size === 0) {
    const singleDayOnlyRegex = new RegExp(
      `\\b(?:para\\s+(?:el|este)(?:\\s+dia)?|este(?:\\s+dia)?|el\\s+dia|del\\s+dia|noche\\s+del|libre\\s+el|disponibilidad\\s+(?:para\\s+)?(?:el|este)|el)\\s+(\\d{1,2})\\b(?!\\s*(?:al|a|y|hasta|-|\\/)\\s*\\d|\\s*(?:de\\s+|d[e']\\s*)?(?:${monthNamesPattern})|\\s*(?:personas?|adultos?|huespedes?|noches?|dias?|pm|am|horas?|cop|\\$|%|de\\s+cada|por\\s+ciento))`,
      'gi'
    );
    for (const m of norm.matchAll(singleDayOnlyRegex)) {
      const d = Number(m[1]);
      if (d >= 1 && d <= 31) {
        let targetMonth = refMonth;
        let targetYear = refYear;
        if (d < refDay) {
          targetMonth = refMonth === 12 ? 1 : refMonth + 1;
          targetYear = refMonth === 12 ? refYear + 1 : refYear;
        }
        addSafeYmd(targetYear, targetMonth, d);
      }
    }
  }

  return [...foundDates].sort();
};

/**
 * Consulta los eventos ocupados en el calendario en un rango amplio de fechas (por defecto 365 días).
 * Incluye paginación completa (nextPageToken) y hasta 3 reintentos automáticos ante fallos de red/API
 * para garantizar una lectura exhaustiva y evitar respuestas con calendario incompleto o vacío.
 */
const getCalendarBusyRanges = async (aiConfig, startDate, endDate, { throwOnError = false } = {}) => {
  if (!aiConfig || !aiConfig.calendarSyncEnabled) return [];

  const maxAttempts = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { calendar, calendarId } = getCalendarClient(aiConfig);

      // Iniciar 1 día atrás para cubrir estadías en curso y consultar hasta 365 días hacia adelante
      const defaultStart = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const defaultEnd = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

      const timeMin = startDate ? new Date(startDate).toISOString() : defaultStart.toISOString();
      const timeMax = endDate ? new Date(endDate).toISOString() : defaultEnd.toISOString();

      const allItems = [];
      let pageToken = undefined;
      let pageGuard = 0;

      do {
        const response = await calendar.events.list({
          calendarId: calendarId,
          timeMin: timeMin,
          timeMax: timeMax,
          maxResults: 2500,
          singleEvents: true,
          orderBy: 'startTime',
          pageToken
        });
        const pageItems = (response.data.items || []).filter(ev => ev.status !== 'cancelled');
        allItems.push(...pageItems);
        pageToken = response.data.nextPageToken;
        pageGuard++;
      } while (pageToken && pageGuard < 10);

      return allItems.map(ev => ({
        id: ev.id,
        summary: ev.summary || 'Ocupado',
        description: ev.description || '',
        start: ev.start?.dateTime || ev.start?.date,
        end: ev.end?.dateTime || ev.end?.date,
        isAllDay: Boolean(ev.start?.date && !ev.start?.dateTime)
      }));
    } catch (error) {
      lastError = error;
      console.warn(`[GoogleCalendar] Intento ${attempt}/${maxAttempts} fallido al consultar calendario:`, error.message);
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 700 * attempt));
      }
    }
  }

  console.error('[GoogleCalendar] Error definitivo tras 3 intentos consultando calendario:', lastError?.message);
  if (throwOnError) {
    throw lastError || new Error('No se pudo consultar Google Calendar');
  }
  return [];
};

/**
 * Construye un mapa de ocupación noche por noche y genera el resumen estructurado para el prompt de IA.
 * Cuando isNoireBlancHotel=true, ÚNICAMENTE los eventos que mencionen "Noire", "Blanc" o un bloqueo total explícito
 * marcan ocupación, evitando que notas personales, deudas sin la palabra "debe" o festivos bloqueen suites falsamente.
 */
const buildOccupancyByNight = (busyEvents = [], { isNoireBlancHotel = false } = {}) => {
  const nightsMap = new Map(); // YYYY-MM-DD -> Set('Noire' | 'Blanc' | 'General')

  for (const ev of busyEvents) {
    if (!ev || !ev.start) continue;
    if (isAuxiliaryCalendarNote(ev.summary) || isPostponementEvent(ev.summary, ev.description)) continue;

    const startYmd = toBogotaDateStr(ev.start);
    const endYmd = ev.end ? toBogotaDateStr(ev.end) : addDaysToDateStr(startYmd, 1);
    if (!startYmd) continue;

    const suites = detectEventSuite(ev.summary, ev.description);
    if (isNoireBlancHotel && suites.length === 1 && suites[0] === 'General' && !isExplicitFullHotelBlock(ev.summary)) {
      continue;
    }

    // En reservas de alojamiento, las noches ocupadas van desde startYmd (Check-in) hasta el día anterior a endYmd (Check-out)
    let cursor = startYmd;
    let safetyCount = 0;
    if (endYmd > startYmd) {
      while (cursor < endYmd && safetyCount < 60) {
        if (!nightsMap.has(cursor)) nightsMap.set(cursor, new Set());
        const set = nightsMap.get(cursor);
        suites.forEach(s => set.add(s));
        cursor = addDaysToDateStr(cursor, 1);
        safetyCount++;
      }
    } else {
      if (!nightsMap.has(startYmd)) nightsMap.set(startYmd, new Set());
      const set = nightsMap.get(startYmd);
      suites.forEach(s => set.add(s));
    }
  }

  return nightsMap;
};

/**
 * Determina si un mensaje es ÚNICAMENTE un saludo inicial (sin fecha, pregunta ni solicitud concreta)
 */
const isPureGreetingMessage = (text = '', extractedDates = []) => {
  if (Array.isArray(extractedDates) && extractedDates.length > 0) return false;
  const norm = normalizeMatchText(text)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return true;

  const withoutGreetings = norm
    .replace(/\b(hola+|hey+|hi+|hello+|muy|feliz|excelente|lindo|linda|buenas?|buenos?|buen|dias?|tardes?|noches?|saludos?|cordial|saludo|estimad[oa]s?|lucas|la\s+font|ecolodge|como\s+estas?|como\s+estan?|como\s+te\s+va|como\s+les\s+va|que\s+tal|todo\s+bien|mucho\s+gusto|how\s+are\s+you|good\s+morning|good\s+afternoon|good\s+evening|bonjour|bonsoir)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return withoutGreetings.length === 0;
};

/**
 * Determina si el mensaje expresa intención directa de reservar o consultar disponibilidad
 */
const hasReservationOrAvailabilityIntent = (text = '') => {
  const norm = normalizeMatchText(text);
  if (!norm) return false;
  return /\b(reserv\w*|disponib\w*|agendar|separar|apartar|cotiz\w*|estadi\w*|hosped\w*|aloj\w*|quedarnos|quedarme|ir\s+el|ir\s+para)\b/i.test(norm);
};

/**
 * Determina qué suite(s) deben mostrarse en fotos/información según si el cliente
 * ya definió una fecha en la conversación y cuál es la disponibilidad en Google Calendar.
 * - Si el cliente NO ha definido fecha aún: mostrar fotos de ambas cabañas (Noire y Blanc).
 * - Si el cliente YA definió una fecha:
 *   - Si ninguna está reservada (ambas disponibles): mostrar fotos de las dos (Noire y Blanc).
 *   - Si la Blanc está ocupada y la Noire disponible: mostrar SOLO las fotos de la Noire.
 *   - Si la Noire está ocupada y la Blanc disponible: mostrar SOLO las fotos de la Blanc.
 *   - Si ambas están ocupadas: ninguna disponible para esa fecha.
 */
const resolvePhotoSuitePolicy = (busyEvents = [], { userMessage = '', history = [] } = {}) => {
  const nightsMap = buildOccupancyByNight(busyEvents, { isNoireBlancHotel: true });
  const now = new Date();
  const userHistoryMsgs = Array.isArray(history)
    ? history.filter(m => m.role === 'user').slice(-6).map(m => m.content || '')
    : [];

  // Priorizar las fechas mencionadas en el mensaje actual del cliente para que un cambio de fecha
  // no quede contaminado por fechas anteriores descartadas/ocupadas.
  const currentDates = extractQueriedDatesFromText(userMessage || '', now);
  const isCheckOutOnlyFollowUp =
    currentDates.length === 1 &&
    /\b(salir|salida|check\s*-?\s*out)\b/i.test(userMessage || '') &&
    !/\b(entrar|entrada|check\s*-?\s*in|del)\b/i.test(userMessage || '');

  let relevantText = userMessage || '';
  let clientDefinedDates = currentDates;

  if (isCheckOutOnlyFollowUp && userHistoryMsgs.length > 0) {
    relevantText = `${userHistoryMsgs[userHistoryMsgs.length - 1]} ${userMessage || ''}`;
    clientDefinedDates = extractQueriedDatesFromText(relevantText, now);
  } else if (clientDefinedDates.length === 0) {
    for (let i = userHistoryMsgs.length - 1; i >= 0; i--) {
      const histDates = extractQueriedDatesFromText(userHistoryMsgs[i], now);
      if (histDates.length > 0) {
        relevantText = userHistoryMsgs[i];
        clientDefinedDates = histDates;
        break;
      }
    }
  }

  if (clientDefinedDates.length === 0) {
    return {
      hasDefinedDate: false,
      definedDates: [],
      stayNights: [],
      noireAvailable: true,
      blancAvailable: true,
      suitesToShow: ['Noire', 'Blanc'],
      policyCode: 'NO_DATE_SHOW_BOTH'
    };
  }

  // Si el cliente indicó un rango de entrada y salida (ej. "del 15 al 16 de noviembre", "de hoy para mañana" o "check-out 16"),
  // la última fecha consecutiva corresponde al día de salida (Check-out 12:00 m.) y no a una noche adicional.
  let stayNights = [...clientDefinedDates];
  if (
    stayNights.length >= 2 &&
    /\b(al|hasta|salida|salir|check\s*-?\s*out)\b|\bhoy\s+(?:para|a)\s+ma[nñ]ana\b/i.test(relevantText)
  ) {
    const lastYmd = stayNights[stayNights.length - 1];
    const prevYmd = stayNights[stayNights.length - 2];
    if (addDaysToDateStr(prevYmd, 1) === lastYmd) {
      stayNights = stayNights.slice(0, -1);
    }
  }

  let noireBusyAny = false;
  let blancBusyAny = false;
  for (const ymd of stayNights) {
    const occupiedSet = nightsMap.get(ymd) || new Set();
    if (occupiedSet.has('Noire') || occupiedSet.has('General')) noireBusyAny = true;
    if (occupiedSet.has('Blanc') || occupiedSet.has('General')) blancBusyAny = true;
  }

  const noireAvailable = !noireBusyAny;
  const blancAvailable = !blancBusyAny;

  if (noireAvailable && blancAvailable) {
    return {
      hasDefinedDate: true,
      definedDates: clientDefinedDates,
      stayNights,
      noireAvailable: true,
      blancAvailable: true,
      suitesToShow: ['Noire', 'Blanc'],
      policyCode: 'DATE_BOTH_AVAILABLE_SHOW_BOTH'
    };
  }

  if (noireAvailable && !blancAvailable) {
    return {
      hasDefinedDate: true,
      definedDates: clientDefinedDates,
      stayNights,
      noireAvailable: true,
      blancAvailable: false,
      suitesToShow: ['Noire'],
      policyCode: 'DATE_BLANC_BUSY_SHOW_ONLY_NOIRE'
    };
  }

  if (!noireAvailable && blancAvailable) {
    return {
      hasDefinedDate: true,
      definedDates: clientDefinedDates,
      stayNights,
      noireAvailable: false,
      blancAvailable: true,
      suitesToShow: ['Blanc'],
      policyCode: 'DATE_NOIRE_BUSY_SHOW_ONLY_BLANC'
    };
  }

  return {
    hasDefinedDate: true,
    definedDates: clientDefinedDates,
    stayNights,
    noireAvailable: false,
    blancAvailable: false,
    suitesToShow: [],
    policyCode: 'DATE_BOTH_BUSY'
  };
};

/**
 * Extrae datos estructurados de un evento de reserva aplazada en Google Calendar
 */
const parsePostponementEvent = (ev = {}) => {
  const summary = String(ev.summary || '').trim();
  const description = String(ev.description || '').trim();
  const combined = `${summary} ${description}`.trim();

  // Extraer teléfonos (7 a 15 dígitos, permitiendo espacios, guiones o +57)
  const phoneMatches = combined.match(/(?:\+?\d[\d\s-]{5,15}\d)/g) || [];
  const phones = [];
  for (const rawPhone of phoneMatches) {
    // Evitar confundir valores monetarios ($200.000) con teléfonos si vienen precedidos de $
    const idx = combined.indexOf(rawPhone);
    if (idx > 0 && combined[idx - 1] === '$') continue;
    const norm = normalizePhoneDigits(rawPhone);
    if (norm.full.length >= 7 && norm.full.length <= 15) {
      phones.push(norm);
    }
  }

  // Extraer menciones de usuario de WhatsApp (@usuario)
  const handleMatches = [...combined.matchAll(/@([a-zA-Z0-9._-]{2,})/g)].map(m => normalizeMatchText(m[1]));
  const whatsappHandles = [...new Set(handleMatches)];

  // Detectar suite si se especificó en el evento
  const detectedSuites = detectEventSuite(combined).filter(s => s !== 'General');

  // Detectar abono si se especificó (ej. "abono $200.000")
  const abonoMatch = combined.match(/abono\s*(?:de)?\s*:?\s*(\$?\s*[\d.,]+)/i);
  const abono = abonoMatch ? abonoMatch[1].replace(/\s+/g, '') : '';

  // Extraer pista de nombre/procedencia limpiando palabras clave, montos, suite y teléfonos
  let nameHint = summary
    .replace(/\b(aplazamiento|aplazad[oa]s?|reprogramaci[oó]n|postergad[oa]s?)\b/gi, ' ')
    .replace(/\b(suite|caba[nñ]a|habitaci[oó]n)\s+(noire|blanc)\b/gi, ' ')
    .replace(/\b(noire|blanc)\b/gi, ' ')
    .replace(/abono\s*(?:de)?\s*:?\s*\$?\s*[\d.,]+/gi, ' ')
    .replace(/\$[\d.,]+/g, ' ')
    .replace(/@[a-zA-Z0-9._-]+/g, ' ')
    .replace(/(?:\+?\d[\d\s-]{5,15}\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const originalDateYmd = ev.start ? toBogotaDateStr(ev.start) : '';
  const originalDateHuman = originalDateYmd ? formatHumanDateEs(originalDateYmd) : '';

  return {
    id: ev.id || '',
    rawSummary: summary,
    rawDescription: description,
    originalDateYmd,
    originalDateHuman,
    suites: detectedSuites,
    abono,
    phones,
    whatsappHandles,
    nameHint
  };
};

/**
 * Busca eventos de aplazamiento en el calendario y determina cuáles coinciden con el cliente actual
 * por número de teléfono, @usuario de WhatsApp o nombre.
 */
const findMatchingPostponements = (busyEvents = [], customerContext = {}) => {
  const postponementEvents = (busyEvents || []).filter(ev =>
    ev && isPostponementEvent(ev.summary, ev.description)
  );

  if (postponementEvents.length === 0) {
    return { matchedPostponements: [], allPostponements: [] };
  }

  const parsedList = postponementEvents.map(parsePostponementEvent);

  const candidatePhones = [customerContext.cleanFrom, customerContext.extraPhone]
    .filter(Boolean)
    .map(normalizePhoneDigits)
    .filter(p => p.full.length >= 7);

  const candidateNames = [customerContext.contactName, customerContext.customerName]
    .filter(Boolean)
    .map(normalizeMatchText)
    .map(n => n.replace(/^@+/, '').trim())
    .filter(n => n.length >= 2);

  const recentUserText = normalizeMatchText([
    ...(Array.isArray(customerContext.history)
      ? customerContext.history.filter(m => m.role === 'user').slice(-4).map(m => m.content || '')
      : []),
    customerContext.userMessage || ''
  ].join(' '));

  const matchedPostponements = [];

  for (const item of parsedList) {
    let matchReason = '';

    // 1. Coincidencia exacta por teléfono (últimos 10 dígitos o completo)
    for (const cPhone of candidatePhones) {
      if (item.phones.some(p => p.last10 === cPhone.last10 || p.full === cPhone.full)) {
        matchReason = 'teléfono';
        break;
      }
    }

    // 2. Coincidencia por @usuario de WhatsApp
    if (!matchReason && item.whatsappHandles.length > 0) {
      for (const handle of item.whatsappHandles) {
        if (candidateNames.some(cn => cn === handle || cn.includes(handle) || handle.includes(cn))) {
          matchReason = '@usuario';
          break;
        }
      }
    }

    // 3. Coincidencia por nombre (en contactName/customerName o mencionado por el usuario en el chat)
    if (!matchReason && item.nameHint) {
      const hintTokens = normalizeMatchText(item.nameHint)
        .split(/\s+/)
        .filter(t => t.length >= 3);
      if (hintTokens.length >= 2) {
        const textSources = [...candidateNames, recentUserText].filter(Boolean);
        for (const src of textSources) {
          const matchingTokens = hintTokens.filter(t => new RegExp(`\\b${t}\\b`, 'i').test(src));
          if (matchingTokens.length >= 2) {
            matchReason = 'nombre';
            break;
          }
        }
      }
    }

    if (matchReason) {
      matchedPostponements.push({ ...item, matchReason });
    }
  }

  return {
    matchedPostponements,
    allPostponements: parsedList
  };
};

/**
 * Genera el reporte detallado de disponibilidad para inyectar a la IA, destacando las fechas consultadas por el cliente
 */
const formatCalendarAvailabilityForPrompt = (busyEvents = [], { userMessage = '', history = [], aiConfig = null, customerContext = null } = {}) => {
  const todayYmd = toBogotaDateStr(new Date());
  const todayHuman = formatHumanDateEs(todayYmd);

  // Detectar si el negocio maneja las suites Noire y Blanc
  const promptText = `${aiConfig?.basePrompt || ''} ${aiConfig?.menuContent || ''}`;
  const isNoireBlancHotel = /\bnoire\b/i.test(promptText) && /\bblanc\b/i.test(promptText);

  const nightsMap = buildOccupancyByNight(busyEvents, { isNoireBlancHotel });

  const describeNightStatus = (ymd) => {
    const occupiedSet = nightsMap.get(ymd) || new Set();
    if (isNoireBlancHotel) {
      const noireBusy = occupiedSet.has('Noire') || occupiedSet.has('General');
      const blancBusy = occupiedSet.has('Blanc') || occupiedSet.has('General');

      if (noireBusy && blancBusy) {
        return {
          fullyBooked: true,
          noireAvailable: false,
          blancAvailable: false,
          summaryLine: `❌ SIN DISPONIBILIDAD (Ambas suites: Noire OCUPADA y Blanc OCUPADA)`
        };
      }
      if (noireBusy && !blancBusy) {
        return {
          fullyBooked: false,
          noireAvailable: false,
          blancAvailable: true,
          summaryLine: `⚠️ DISPONIBILIDAD PARCIAL: Suite Noire OCUPADA | ✅ Suite Blanc DISPONIBLE`
        };
      }
      if (!noireBusy && blancBusy) {
        return {
          fullyBooked: false,
          noireAvailable: true,
          blancAvailable: false,
          summaryLine: `⚠️ DISPONIBILIDAD PARCIAL: Suite Blanc OCUPADA | ✅ Suite Noire DISPONIBLE`
        };
      }
      return {
        fullyBooked: false,
        noireAvailable: true,
        blancAvailable: true,
        summaryLine: `✅ TOTALMENTE DISPONIBLE (Suite Noire DISPONIBLE y Suite Blanc DISPONIBLE)`
      };
    }

    if (occupiedSet.size > 0) {
      return {
        fullyBooked: true,
        summaryLine: `❌ OCUPADO (${[...occupiedSet].join(', ')})`
      };
    }
    return {
      fullyBooked: false,
      summaryLine: `✅ DISPONIBLE`
    };
  };

  // Extraer fechas mencionadas en el mensaje actual y en los últimos mensajes de la conversación
  const recentText = [
    ...history.slice(-4).map(m => m.content || ''),
    userMessage || ''
  ].join(' ');
  const extractedDates = extractQueriedDatesFromText(recentText, new Date());
  // Asegurar que siempre se verifique al menos la fecha actual (hoy / esta noche)
  const queriedDates = [...new Set([todayYmd, ...extractedDates])].sort();

  const nowBogota = new Date();
  const bogotaHour = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: BOGOTA_TZ,
    hour: 'numeric',
    hour12: false
  }).format(nowBogota));
  const bogotaTimeHuman = new Intl.DateTimeFormat('es-CO', {
    timeZone: BOGOTA_TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  }).format(nowBogota);

  let greetingByTime = '¡Muy buenas noches! 🌙';
  let periodName = 'noche';
  if (bogotaHour >= 5 && bogotaHour < 12) {
    greetingByTime = '¡Muy buenos días! ☀️';
    periodName = 'mañana';
  } else if (bogotaHour >= 12 && bogotaHour < 18) {
    greetingByTime = '¡Muy buenas tardes! 🌤️';
    periodName = 'tarde';
  }

  const lines = [];
  lines.push(`📅 FECHA Y HORA ACTUAL DEL SISTEMA (Colombia): ${todayHuman} - ${bogotaTimeHuman} (franja: ${periodName})`);
  const isFirstConversationTurn = !Array.isArray(history) || history.length === 0;
  const currentMsgDates = extractQueriedDatesFromText(userMessage || '', new Date());
  const isPureGreeting = isPureGreetingMessage(userMessage || '', currentMsgDates);
  const bookingOrAvailIntent = hasReservationOrAvailabilityIntent(userMessage || '');

  if (isNoireBlancHotel) {
    if (isFirstConversationTurn) {
      if (isPureGreeting) {
        lines.push(`👋 FORMATO DE SALUDO INICIAL (El cliente solo envió un saludo sin consulta ni fecha aún):`);
        lines.push(`   "¡Hola!… Soy Lucas, asesor virtual de La Font Ecolodge. 🌿✨\n\nQué alegría que estés pensando en nosotros para tu próxima escapada.\n\nCuéntame, ¿qué te gustaría saber? ¡Será un gusto ayudarte! 🤩"`);
      } else {
        lines.push(`👋 PRIMER MENSAJE CON CONSULTA O SOLICITUD CONCRETA (OBLIGATORIO SALUDAR Y RESPONDER EN EL MISMO MENSAJE):`);
        lines.push(`   • Está ESTRICTAMENTE PROHIBIDO responder solo con el saludo de bienvenida o cerrar con "Cuéntame, ¿qué te gustaría saber?".`);
        lines.push(`   • Inicia con un saludo y presentación breve (ej. "¡Hola! Soy Lucas, asesor virtual de La Font Ecolodge. 🌿✨ Qué alegría que estés pensando en nosotros para tu próxima escapada.") e INMEDIATAMENTE en ese mismo mensaje responde por completo lo que preguntó o solicitó el cliente (incluyendo disponibilidad real del calendario y tarifa oficial si dio una fecha).`);
      }
    } else {
      lines.push(`💬 CONVERSACIÓN ACTIVA (YA SALUDADO): NO repitas el saludo oficial ni empieces con "Hola." cada respuesta; responde con naturalidad y continuidad al mensaje del cliente.`);
    }
    lines.push(`✍️ REGLA INQUEBRANTABLE DE ORTOGRAFÍA Y GRAMÁTICA (CERO ERRORES): Revisa minuciosamente cada palabra antes de responder. Está ESTRICTAMENTE PROHIBIDO cometer errores ortográficos, de digitación (typos como "planendando" en lugar de "planeando"), repetición de palabras ("el el") o falta de tildes y signos de apertura (¿ / ¡).`);
    lines.push(`🏨 UNIDADES Y CAPACIDAD DEL ALOJAMIENTO: Este hotel cuenta ÚNICAMENTE con 2 suites en total: Suite Noire y Suite Blanc.`);
    lines.push(`⚠️ REGLA DE OCUPACIÓN POR NOCHE: Cada fecha listada corresponde a la NOCHE de hospedaje (Check-in a las 3:00 PM de ese día y Check-out a las 12:00 PM del día siguiente; o late check-out hasta la 1:30 p. m. en noches de Experiencia Premium). Si para una noche tanto Noire como Blanc aparecen OCUPADAS, significa que NO HAY NINGUNA SUITE DISPONIBLE para esa noche.`);
    lines.push(`💵 REGLA INQUEBRANTABLE DE TARIFAS OFICIALES (POR NOCHE Y POR SUITE):`);
    lines.push(`  1. Tarifa Mínima / Estándar ($550.000 COP por noche para 2 adultos, check-out 12:00 m.): aplica para todos los demás días (Dom–Lun NO festivo, Lun–Mar, Mar–Mié, Mié–Jue, Jue–Vie cuando el día siguiente NO es festivo en Colombia).`);
    lines.push(`  2. Tarifa de Experiencia Premium Fin de Semana y Festivos ($750.000 COP por noche para 2 adultos con desayuno y late check-out hasta la 1:30 p. m.): aplica ESTRICTAMENTE para noches de Vie–Sáb, Sáb–Dom, Dom–Lun festivo y cualquier noche víspera de día festivo en Colombia (como 31 dic–1 ene Año Nuevo, 24–25 dic Navidad, Jueves/Viernes Santo, 7–8 dic, etc.).`);
    lines.push(`  3. REGLA ESTRICTA SOBRE PERSONA ADICIONAL (NO MENCIONAR ESPONTÁNEAMENTE): Está PROHIBIDO ofrecer o mencionar la capacidad o el costo de persona adicional por iniciativa propia. Cotiza siempre para 2 adultos. ÚNICAMENTE si el cliente pregunta expresamente por una 3ra persona o persona adicional, infórmale que se permite máximo 1 persona adicional por suite con un valor de $150.000 COP por noche (en noches de tarifa Estándar de $550.000) o $200.000 COP por noche (en noches de Experiencia Premium Fin de Semana / Festivos de $750.000).`);
    lines.push(`  4. REGLA ESTRICTA SOBRE RESTAURANTE, ALMUERZOS/CENAS Y MINIBAR: El archivo "La_Font_Ecolodge_Menu_Habitacion.pdf" NO es un menú de almuerzos ni cenas, es únicamente el MINIBAR de la suite. Cuando el cliente pregunte por almorzar, cenar o restaurante, infórmale que puede pedir servicio a domicilio de nuestros restaurantes aliados (en Buenavista y Caicedonia), compártele SIEMPRE los menús de los restaurantes aliados ("CARTA MENU TERRA.pdf", "Menu Domingo.pdf" y "Shoppers caicedonia.pdf"), y respecto a la suite menciona únicamente que el minibar cuenta con Otras Bebidas (agua, Coca-Cola, Té Hatsu, Electrolit) y Snacks (café Nespresso, papas Pringles, galletas Cocosette y Cafecitas, salchicha Zenú, platanitos, papas Monterojo y mezcla de frutos secos).`);
    lines.push(`  5. CONDICIÓN DE PAGO Y MEDIOS DE PAGO PARA RESERVAR: "Para realizar la reserva, se requiere del pago total o de un anticipo mínimo del 60% del valor total de la estadía y los servicios adicionales.\n\nAceptamos pagos mediante transferencia bancaria a Bancolombia, Nequi, DaviPlata y tarjetas débito o crédito."`);
    lines.push(`  6. PROHIBICIÓN ABSOLUTA: La tarifa mínima del hotel para 2 personas es $550.000 COP. JAMÁS menciones precios de $350.000 ni ningún otro valor inventado, y NUNCA escribas el signo "$" sin el número completo al lado.`);
    lines.push(`  7. FLUIDEZ CONVERSACIONAL Y CERO INSISTENCIA CON FECHAS: NO termines tus mensajes repitiendo "¿Te gustaría que verifiquemos disponibilidad para alguna fecha en especial?" ni "¿Te gustaría que verifiquemos las fechas exactas... para confirmar tu reserva?". Si el cliente está preguntando por fotos, diferencias entre suites, alimentación, planes turísticos, servicios adicionales, mascotas u horarios, respóndele con calidez sobre la experiencia SIN presionarlo por una fecha al final del mensaje.`);

    const photoPolicy = resolvePhotoSuitePolicy(busyEvents, { userMessage, history });

    // Directiva explícita cuando el cliente consulta una fecha o pide reservar directamente
    if (photoPolicy.hasDefinedDate && (currentMsgDates.length > 0 || bookingOrAvailIntent)) {
      const recentUserCombined = normalizeMatchText([
        ...(Array.isArray(history) ? history.filter(m => m.role === 'user').slice(-3).map(m => m.content || '') : []),
        userMessage || ''
      ].join(' '));
      const pickedNoire = /\bnoire\b/i.test(recentUserCombined);
      const pickedBlanc = /\bblanc\b/i.test(recentUserCombined);
      const hasSingleSuiteChoice = (pickedNoire && !pickedBlanc) || (pickedBlanc && !pickedNoire);
      const chosenSuiteName = pickedNoire && !pickedBlanc ? 'Suite Noire' : 'Suite Blanc';
      const datesLabel = photoPolicy.stayNights.map(formatHumanDateEs).join(', ');

      lines.push(`📌 ACCIÓN OBLIGATORIA PARA LA CONSULTA DE FECHA/RESERVA (${datesLabel}):`);
      if (photoPolicy.policyCode === 'DATE_BOTH_AVAILABLE_SHOW_BOTH') {
        if (!hasSingleSuiteChoice) {
          lines.push(`   • AMBAS suites (*Suite Noire* y *Suite Blanc*) están DISPONIBLES para esa fecha. Confirma inmediatamente la disponibilidad y la tarifa oficial de la noche (ver sección 🎯 abajo) y pregúntale directamente por cuál de las dos habitaciones (*Suite Noire* o *Suite Blanc*) está interesado(a) para continuar con su reserva (puedes ofrecerle también compartir fotos/detalles si aún no las conoce).`);
        } else {
          lines.push(`   • La *${chosenSuiteName}* está DISPONIBLE para esa fecha. Confirma inmediatamente la disponibilidad y la tarifa oficial de la noche (ver sección 🎯 abajo) e indícale con amabilidad los datos necesarios para avanzar con su reserva.`);
        }
      } else if (photoPolicy.policyCode === 'DATE_BLANC_BUSY_SHOW_ONLY_NOIRE') {
        lines.push(`   • ÚNICAMENTE la *Suite Noire* está DISPONIBLE para esa fecha. Confirma en positivo SOLO la disponibilidad de la *Suite Noire* con su tarifa oficial (sin mencionar que la otra suite está ocupada, salvo que el cliente haya preguntado expresamente por la *Suite Blanc*) y pregúntale si desea reservarla o conocer sus fotos/detalles.`);
      } else if (photoPolicy.policyCode === 'DATE_NOIRE_BUSY_SHOW_ONLY_BLANC') {
        lines.push(`   • ÚNICAMENTE la *Suite Blanc* está DISPONIBLE para esa fecha. Confirma en positivo SOLO la disponibilidad de la *Suite Blanc* con su tarifa oficial (sin mencionar que la otra suite está ocupada, salvo que el cliente haya preguntado expresamente por la *Suite Noire*) y pregúntale si desea reservarla o conocer sus fotos/detalles.`);
      } else {
        lines.push(`   • Ambas suites (*Suite Noire* y *Suite Blanc*) están OCUPADAS para esa fecha. Infórmale con amabilidad que esa noche no hay disponibilidad y ofrécele de inmediato las fechas cercanas disponibles listadas en la sección 🎯 abajo.`);
      }
    } else if (!photoPolicy.hasDefinedDate && bookingOrAvailIntent) {
      lines.push(`📌 ACCIÓN OBLIGATORIA PARA INTENCIÓN DE RESERVA SIN FECHA AÚN:`);
      lines.push(`   • El cliente desea reservar pero aún no ha indicado la fecha ni la suite. Menciona nuestras dos suites (*Suite Noire* y *Suite Blanc*) y pregúntale en un solo mensaje para qué fecha(s) desea reservar y por cuál de las dos suites está interesado(a).`);
    }

    if (photoPolicy.hasDefinedDate && photoPolicy.stayNights.length > 0) {
      const stayBreakdown = photoPolicy.stayNights.map(ymd => {
        const r = getNoireBlancNightRateInfo(ymd);
        return `${formatHumanDateEs(ymd)}: ${r ? r.formattedPrice : '$550.000 COP'}`;
      });
      const stayTotalCop = photoPolicy.stayNights.reduce((acc, ymd) => {
        const r = getNoireBlancNightRateInfo(ymd);
        return acc + (r ? r.priceCop : 550000);
      }, 0);
      const checkOutYmd = addDaysToDateStr(photoPolicy.stayNights[photoPolicy.stayNights.length - 1], 1);
      lines.push(`🧾 RESUMEN CONSOLIDADO VERIFICADO EN GOOGLE CALENDAR PARA LA ESTADÍA CONSULTADA (${photoPolicy.stayNights.length} noche(s): Check-in ${photoPolicy.stayNights[0]} -> Check-out ${checkOutYmd}):`);
      lines.push(`   • *Suite Noire*: ${photoPolicy.noireAvailable ? '✅ DISPONIBLE todas las noches de la estadía' : '❌ OCUPADA en al menos una noche de la estadía'}`);
      lines.push(`   • *Suite Blanc*: ${photoPolicy.blancAvailable ? '✅ DISPONIBLE todas las noches de la estadía' : '❌ OCUPADA en al menos una noche de la estadía'}`);
      lines.push(`   • Desglose oficial por noche (2 adultos): ${stayBreakdown.join(' + ')} → TOTAL ESTADÍA: $${stayTotalCop.toLocaleString('es-CO')} COP`);
      lines.push(`   • REGLA ABSOLUTA: JAMÁS inviertas ni contradigas este resumen. Si *Suite Noire* dice ✅ DISPONIBLE y *Suite Blanc* dice ❌ OCUPADA, ofrece SOLO *Suite Noire* y NUNCA digas que Noire está ocupada ni que Blanc está disponible.`);
    }

    lines.push(`📸 REGLA OBLIGATORIA PARA MOSTRAR / ENVIAR FOTOS DE LAS HABITACIONES O CABAÑAS (NOIRE Y BLANC):`);
    lines.push(`  - Si el cliente solicita fotos de las habitaciones/cabañas ANTES de definir una fecha: debes mostrar/enviar las fotos de LAS DOS cabañas (Suite Noire y Suite Blanc).`);
    lines.push(`  - Si el cliente YA definió una fecha:`);
    lines.push(`    • Si para dicha fecha NINGUNA está reservada (ambas disponibles): muestra/envía las fotos de LAS DOS cabañas (Suite Noire y Suite Blanc).`);
    lines.push(`    • Si para dicha fecha la Suite Blanc está ocupada y la Suite Noire está disponible: muestra/envía ÚNICAMENTE las fotos de la Suite Noire.`);
    lines.push(`    • Si para dicha fecha la Suite Noire está ocupada y la Suite Blanc está disponible: muestra/envía ÚNICAMENTE las fotos de la Suite Blanc.`);
    if (!photoPolicy.hasDefinedDate) {
      lines.push(`  👉 ESTADO ACTUAL EN ESTA CONVERSACIÓN: El cliente AÚN NO ha definido una fecha. Si solicita fotos de las habitaciones/cabañas, muestra y envía las fotos de LAS DOS cabañas (Suite Noire y Suite Blanc).`);
    } else if (photoPolicy.policyCode === 'DATE_BOTH_AVAILABLE_SHOW_BOTH') {
      lines.push(`  👉 ESTADO ACTUAL PARA LA FECHA DEFINIDA POR EL CLIENTE (${photoPolicy.stayNights.join(', ')}): Ninguna cabaña está reservada (Noire DISPONIBLE y Blanc DISPONIBLE). Si solicita fotos, muestra y envía las fotos de LAS DOS cabañas (Suite Noire y Suite Blanc).`);
    } else if (photoPolicy.policyCode === 'DATE_BLANC_BUSY_SHOW_ONLY_NOIRE') {
      lines.push(`  👉 ESTADO ACTUAL PARA LA FECHA DEFINIDA POR EL CLIENTE (${photoPolicy.stayNights.join(', ')}): La Suite Blanc está OCUPADA y solo la Suite Noire está DISPONIBLE. Si solicita fotos, muestra y envía ÚNICAMENTE las fotos de la Suite Noire (PROHIBIDO mostrar o enviar fotos de la Suite Blanc).`);
    } else if (photoPolicy.policyCode === 'DATE_NOIRE_BUSY_SHOW_ONLY_BLANC') {
      lines.push(`  👉 ESTADO ACTUAL PARA LA FECHA DEFINIDA POR EL CLIENTE (${photoPolicy.stayNights.join(', ')}): La Suite Noire está OCUPADA y solo la Suite Blanc está DISPONIBLE. Si solicita fotos, muestra y envía ÚNICAMENTE las fotos de la Suite Blanc (PROHIBIDO mostrar o enviar fotos de la Suite Noire).`);
    } else {
      lines.push(`  👉 ESTADO ACTUAL PARA LA FECHA DEFINIDA POR EL CLIENTE (${photoPolicy.stayNights.join(', ')}): Ambas cabañas (Noire y Blanc) están OCUPADAS. Infórmale amablemente y ofrécele las fechas cercanas disponibles.`);
    }
  }

  if (queriedDates.length > 0) {
    lines.push(`\n🎯 VERIFICACIÓN EXACTA DE DISPONIBILIDAD Y TARIFA PARA HOY Y FECHAS CONSULTADAS:`);
    for (const qYmd of queriedDates) {
      const nextYmd = addDaysToDateStr(qYmd, 1);
      const status = describeNightStatus(qYmd);
      const rateInfo = isNoireBlancHotel ? getNoireBlancNightRateInfo(qYmd) : null;
      const rateSuffix = rateInfo ? ` | ${rateInfo.summaryText}` : '';
      lines.push(`  • Noche del ${formatHumanDateEs(qYmd)} [Check-in ${qYmd} -> Check-out ${nextYmd}]: ${status.summaryLine}${rateSuffix}`);

      // Si está totalmente ocupada, buscar las fechas cercanas disponibles para sugerirle al cliente
      if (status.fullyBooked) {
        const nearbyAvailable = [];
        for (let offset of [-2, -1, 1, 2, 3, 4, 7]) {
          const candYmd = addDaysToDateStr(qYmd, offset);
          if (candYmd >= todayYmd) {
            const candStatus = describeNightStatus(candYmd);
            if (!candStatus.fullyBooked) {
              const candRate = isNoireBlancHotel ? getNoireBlancNightRateInfo(candYmd) : null;
              nearbyAvailable.push(`${formatHumanDateEs(candYmd)} (${candStatus.summaryLine}${candRate ? ` - ${candRate.formattedPrice}` : ''})`);
            }
          }
          if (nearbyAvailable.length >= 3) break;
        }
        if (nearbyAvailable.length > 0) {
          lines.push(`    💡 Fechas cercanas con disponibilidad para ofrecer como alternativa: ${nearbyAvailable.join(' | ')}`);
        }
      }
    }
  }

  // Listar todas las noches con ocupación registrada desde hoy en adelante
  const occupiedDatesSorted = [...nightsMap.keys()].filter(d => d >= todayYmd).sort();
  if (occupiedDatesSorted.length > 0) {
    lines.push(`\n📋 REGISTRO DE NOCHES CON OCUPACIÓN EN GOOGLE CALENDAR (Las noches no listadas aquí tienen ambas suites disponibles):`);
    for (const ymd of occupiedDatesSorted.slice(0, 120)) {
      const status = describeNightStatus(ymd);
      lines.push(`  - Noche ${ymd} (${formatHumanDateEs(ymd)}): ${status.summaryLine}`);
    }
  } else {
    lines.push(`\n📋 Actualmente no hay noches ocupadas registradas a partir de hoy (${todayYmd}).`);
  }

  // Detectar reservas aplazadas en el calendario y cruzarlas con el cliente actual
  const { matchedPostponements, allPostponements } = findMatchingPostponements(busyEvents, {
    ...(customerContext || {}),
    userMessage,
    history
  });

  if (matchedPostponements.length > 0) {
    lines.push(`\n🔄 RESERVACIÓN APLAZADA DETECTADA PARA ESTE CLIENTE (Coincidencia por ${matchedPostponements.map(m => m.matchReason).join(', ')}):`);
    for (const mp of matchedPostponements) {
      const details = [
        `Registro en calendario: "${mp.rawSummary}"`,
        mp.originalDateHuman ? `Fecha original marcada: ${mp.originalDateHuman}` : '',
        mp.nameHint ? `Nombre/referencia: ${mp.nameHint}` : '',
        mp.suites.length > 0 ? `Suite original: ${mp.suites.join(', ')}` : '',
        mp.abono ? `Abono registrado: ${mp.abono}` : '',
        mp.rawDescription ? `Notas adicionales: ${mp.rawDescription}` : ''
      ].filter(Boolean).join(' | ');
      lines.push(`  • ${details}`);
    }
    lines.push(`  📌 REGLA DE ATENCIÓN PARA CLIENTE CON RESERVA APLAZADA:`);
    lines.push(`    1. Saluda al cliente con calidez por su nombre (usando el nombre registrado arriba o su nombre de WhatsApp).`);
    lines.push(`    2. NO menciones la reserva aplazada de forma espontánea si el cliente no ha hablado de retomar/reprogramar su estadía.`);
    lines.push(`    3. ÚNICAMENTE cuando el cliente indique que quiere retomar o reprogramar su estadía, o haga referencia a dicha reservación aplazada, confírmale amablemente que se le tiene en cuenta su reserva aplazada (mencionando los datos que consten en el registro, como su abono o suite si figuran, sin inventar datos adicionales) y continúa resolviendo sus dudas para que fije la nueva fecha.`);
    lines.push(`    4. La marca de aplazamiento en Google Calendar la gestiona manualmente el administrador; cuando el cliente confirme su nueva fecha, registra la nueva reservación normalmente.`);
  } else if (allPostponements.length > 0) {
    lines.push(`\n🔄 REGISTRO DE RESERVAS APLAZADAS EN CALENDARIO (Consultar SOLO si el cliente menciona que tiene una reserva aplazada y da su nombre, teléfono o @usuario):`);
    for (const ap of allPostponements.slice(0, 20)) {
      lines.push(`  • "${ap.rawSummary}"${ap.originalDateHuman ? ` (${ap.originalDateHuman})` : ''}`);
    }
    lines.push(`  📌 Si el cliente menciona que tenía una reserva aplazada y coincide con alguno de estos registros, confírmale que se le tiene en cuenta y ayúdale a resolver sus dudas para fijar la nueva fecha.`);
  }

  return lines.join('\n');
};

/**
 * Convierte una fecha de entrada/salida (YYYY-MM-DD o ISO) en un Date con la hora oficial de Check-In (15:00) o Check-Out (12:00) en Colombia (-05:00)
 */
const parseHotelBogotaDateTime = (rawDate, defaultHour = 15) => {
  if (!rawDate) return null;
  const str = String(rawDate).trim();
  const hStr = String(defaultHour).padStart(2, '0');
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return new Date(`${str}T${hStr}:00:00-05:00`);
  }
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(str)) {
    const normalized = str.replace(/\s+/, 'T');
    return new Date(`${normalized}:00-05:00`);
  }
  const parsed = new Date(str);
  return isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Crea un evento de reservación en Google Calendar (validando previamente que no esté totalmente ocupado)
 */
const createReservationEvent = async (aiConfig, reservationData, customerPhone = '') => {
  try {
    if (!aiConfig || !aiConfig.calendarSyncEnabled) {
      return null;
    }

    const { calendar, calendarId } = getCalendarClient(aiConfig);

    const roomType = reservationData.roomType || 'Alojamiento';
    const customerName = reservationData.customerName || 'Cliente';
    const customerOrigin = (reservationData.customerOrigin || '').trim();
    const guestsCount = reservationData.guestsCount || 1;
    const total = reservationData.total || 0;
    const notes = reservationData.notes || '';

    // Determinar fechas de inicio (Check-in 15:00) y fin (Check-out 12:00) en hora de Colombia (-05:00)
    let checkInDate = parseHotelBogotaDateTime(reservationData.checkIn, 15) || new Date();
    let checkOutDate = parseHotelBogotaDateTime(reservationData.checkOut, 12);

    if (!checkOutDate || checkOutDate <= checkInDate) {
      const checkInYmd = toBogotaDateStr(checkInDate);
      const nextDayYmd = addDaysToDateStr(checkInYmd, 1);
      checkOutDate = new Date(`${nextDayYmd}T12:00:00-05:00`);
    }

    // Verificar ocupación antes de crear el evento para evitar sobre-reservas en fechas llenas
    const checkInYmd = toBogotaDateStr(checkInDate);
    const busyEvents = await getCalendarBusyRanges(
      aiConfig,
      new Date(checkInDate.getTime() - 24 * 60 * 60 * 1000),
      new Date(checkOutDate.getTime() + 24 * 60 * 60 * 1000)
    );
    const nightsMap = buildOccupancyByNight(busyEvents);
    const occupiedOnCheckIn = nightsMap.get(checkInYmd) || new Set();
    const requestedSuites = detectEventSuite(roomType);

    if (occupiedOnCheckIn.has('Noire') && occupiedOnCheckIn.has('Blanc')) {
      console.warn(`[GoogleCalendar] ⛔ Se bloqueó la creación automática de reserva para ${checkInYmd}: ambas suites (Noire y Blanc) ya están ocupadas.`);
      return null;
    }
    if (requestedSuites.includes('Noire') && occupiedOnCheckIn.has('Noire')) {
      console.warn(`[GoogleCalendar] ⛔ Se bloqueó la creación automática de reserva para ${checkInYmd}: la Suite Noire ya está ocupada.`);
      return null;
    }
    if (requestedSuites.includes('Blanc') && occupiedOnCheckIn.has('Blanc')) {
      console.warn(`[GoogleCalendar] ⛔ Se bloqueó la creación automática de reserva para ${checkInYmd}: la Suite Blanc ya está ocupada.`);
      return null;
    }

    const originSuffix = customerOrigin ? ` - ${customerOrigin}` : '';
    const eventPayload = {
      summary: `Reserva: ${roomType} - ${customerName}${originSuffix}`,
      description: [
        `📌 Reservación confirmada automáticamente vía WhatsApp`,
        `👤 Huésped: ${customerName}`,
        customerOrigin ? `📍 Procedencia: ${customerOrigin}` : '',
        `📱 Teléfono: ${customerPhone}`,
        `🏡 Alojamiento: ${roomType}`,
        `👥 Huéspedes: ${guestsCount}`,
        `💰 Total: $${total.toLocaleString('es-CO')}`,
        notes ? `📝 Notas: ${notes}` : ''
      ].filter(Boolean).join('\n'),
      start: {
        dateTime: checkInDate.toISOString(),
        timeZone: 'America/Bogota'
      },
      end: {
        dateTime: checkOutDate.toISOString(),
        timeZone: 'America/Bogota'
      },
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'email', minutes: 24 * 60 },
          { method: 'popup', minutes: 60 }
        ]
      }
    };

    const createdEvent = await calendar.events.insert({
      calendarId: calendarId,
      requestBody: eventPayload
    });

    console.log(`[GoogleCalendar] Evento de reservación creado exitosamente: "${eventPayload.summary}" (ID: ${createdEvent.data.id})`);

    return {
      eventId: createdEvent.data.id,
      eventLink: createdEvent.data.htmlLink,
      summary: createdEvent.data.summary,
      start: createdEvent.data.start,
      end: createdEvent.data.end
    };

  } catch (error) {
    console.error('[GoogleCalendar] Error creando evento en Google Calendar:', error.message);
    return null;
  }
};

module.exports = {
  parseServiceAccountCredentials,
  getCalendarClient,
  testCalendarConnection,
  getCalendarBusyRanges,
  addDaysToDateStr,
  buildOccupancyByNight,
  resolvePhotoSuitePolicy,
  formatCalendarAvailabilityForPrompt,
  extractQueriedDatesFromText,
  createReservationEvent,
  isColombianHoliday,
  getNoireBlancNightRateInfo,
  isPostponementEvent,
  parsePostponementEvent,
  findMatchingPostponements,
  isPureGreetingMessage,
  hasReservationOrAvailabilityIntent
};
