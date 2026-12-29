const JSZip = require('jszip');
const TEMPLATE_BASE64 = require('./consentDocxTemplate.js');
const { parsePickupPersonsFromRow } = require('./consent.js');

const MONTHS_GENITIVE_RU = [
    'января',
    'февраля',
    'марта',
    'апреля',
    'мая',
    'июня',
    'июля',
    'августа',
    'сентября',
    'октября',
    'ноября',
    'декабря'
];

// Узбекистан (Asia/Tashkent, UTC+5, без перехода на летнее время)
const SCHOOL_TZ_OFFSET_MS = 5 * 60 * 60 * 1000;

const WINTER_SCHOOL_PERIOD = {
    startDay: '21',
    startMonth: 'декабря',
    startYear: '2026',
    endDay: '17',
    endMonth: 'января',
    endYear: '2027'
};

function sanitizeXmlText(value) {
    return String(value == null ? '' : value)
        // Удаляем недопустимые в XML 1.0 управляющие символы (кроме \t, \n, \r)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');
}

function escapeXml(value) {
    return sanitizeXmlText(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function buildRunProps({ font = 'Times New Roman', bold = false, color = '1A1A1A', size = 21, underline = false } = {}) {
    const bTag = bold ? '<w:b/>' : '<w:b w:val="0"/>';
    const uTag = underline ? '<w:u w:val="single"/>' : '';
    return (
        '<w:rPr>' +
        `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}" w:eastAsia="${font}"/>` +
        bTag +
        `<w:color w:val="${color}"/>` +
        `<w:sz w:val="${size}"/>` +
        uTag +
        '</w:rPr>'
    );
}

function runText(text, opts = {}) {
    const rPr = buildRunProps(opts);
    const lines = sanitizeXmlText(text).split('\n');
    const inner = lines
        .map((line, idx) => {
            const br = idx > 0 ? '<w:br/>' : '';
            return `${br}<w:t xml:space="preserve">${escapeXml(line)}</w:t>`;
        })
        .join('');
    return `<w:r>${rPr}${inner}</w:r>`;
}

function runBody(text) {
    return runText(text, { font: 'Times New Roman', bold: false, color: '1A1A1A', size: 21, underline: false });
}

function runField(text, fallbackBlank) {
    const clean = sanitizeXmlText(text).trim();
    if (!clean) {
        return runBody(fallbackBlank);
    }
    return runText(clean, { font: 'Times New Roman', bold: false, color: '1A1A1A', size: 21, underline: true });
}

function buildParagraph(runsXml, { before = 0, after = 120, line = 276, pageBreakBefore = false } = {}) {
    const pb = pageBreakBefore ? '<w:pageBreakBefore/>' : '';
    return (
        `<w:p><w:pPr>${pb}` +
        `<w:spacing w:before="${before}" w:after="${after}" w:line="${line}" w:lineRule="auto"/>` +
        '<w:jc w:val="left"/></w:pPr>' +
        runsXml +
        '</w:p>'
    );
}

function getDatePartsInSchoolTz(value) {
    if (!value) return null;
    const raw = new Date(value);
    if (Number.isNaN(raw.getTime())) return null;
    const shifted = new Date(raw.getTime() + SCHOOL_TZ_OFFSET_MS);
    const day = String(shifted.getUTCDate()).padStart(2, '0');
    const monthName = MONTHS_GENITIVE_RU[shifted.getUTCMonth()] || '';
    const year = String(shifted.getUTCFullYear());
    return { day, monthName, year };
}

function formatPickupPersonsForDocx(row) {
    const list = parsePickupPersonsFromRow(row);
    if (list.length === 0) {
        const legacy = sanitizeXmlText(row?.pickup_persons || '').trim();
        return legacy || 'Не указаны';
    }
    if (list.length === 1) {
        const p = list[0];
        return p.phone ? `${p.full_name} — ${p.phone}` : p.full_name;
    }
    return list
        .map((p, i) => `${i + 1}. ${p.phone ? `${p.full_name} — ${p.phone}` : p.full_name}`)
        .join('\n');
}

function buildConsentPageXml(row, pageIndex) {
    const parentName = sanitizeXmlText(row?.parent_full_name || '').trim();
    const phone = sanitizeXmlText(row?.phone || '').trim();
    const childName = sanitizeXmlText(row?.child_full_name || '').trim();
    const schoolClass = sanitizeXmlText(row?.school_class || '').trim();
    const restrictionsRaw = sanitizeXmlText(row?.restrictions || '').trim();
    const restrictionsText = restrictionsRaw || 'Нет';
    const pickupText = formatPickupPersonsForDocx(row);
    const dateParts = getDatePartsInSchoolTz(row?.consent_confirmed_at || row?.updated_at || row?.created_at);

    const paragraphs = [];

    // 1. Заголовок (с разрывом страницы для каждого последующего согласия)
    paragraphs.push(
        buildParagraph(
            runText('8. СОГЛАСИЕ РОДИТЕЛЕЙ (ЗАКОННЫХ ПРЕДСТАВИТЕЛЕЙ)', {
                font: 'Calibri',
                bold: true,
                color: '263545',
                size: 28
            }),
            { before: 0, after: 60, line: 264, pageBreakBefore: pageIndex > 0 }
        )
    );

    // 2. Адресат
    paragraphs.push(
        buildParagraph(
            runText('Директору НОУ «NEW GENERATION SCHOOL»', {
                font: 'Calibri',
                bold: true,
                color: '2B3A4A',
                size: 21
            }),
            { before: 0, after: 100, line: 276 }
        )
    );

    // 3. от ...
    paragraphs.push(
        buildParagraph(
            runBody('от ') + runField(parentName, '______________________________________________________________'),
            { before: 0, after: 100, line: 276 }
        )
    );

    // 4. контактный телефон: ...
    paragraphs.push(
        buildParagraph(
            runBody('контактный телефон: ') + runField(phone, '_____________________________________________'),
            { before: 0, after: 120, line: 276 }
        )
    );

    // 5. СОГЛАСИЕ
    paragraphs.push(
        buildParagraph(
            runBody('СОГЛАСИЕ'),
            { before: 20, after: 120, line: 276 }
        )
    );

    // 6. Основной текст согласия с ФИО родителя, ученика, классом и периодом Зимней школы
    paragraphs.push(
        buildParagraph(
            runBody('Я, ') +
            runField(parentName, '_______________________________________________________________') +
            runBody(', являясь родителем (законным представителем) учащегося(ейся) ') +
            runField(childName, '___________________________________') +
            runBody(', ') +
            runField(schoolClass, '_____') +
            runBody(' класса, даю согласие на участие моего ребёнка в программе «Зимняя школа NEW GENERATION» в период с «') +
            runField(WINTER_SCHOOL_PERIOD.startDay, '___') +
            runBody('» ') +
            runField(WINTER_SCHOOL_PERIOD.startMonth, '__________') +
            runBody(' ') +
            runField(WINTER_SCHOOL_PERIOD.startYear, '202__') +
            runBody(' г. по «') +
            runField(WINTER_SCHOOL_PERIOD.endDay, '___') +
            runBody('» ') +
            runField(WINTER_SCHOOL_PERIOD.endMonth, '__________') +
            runBody(' ') +
            runField(WINTER_SCHOOL_PERIOD.endYear, '202__') +
            runBody(' г., в соответствии с утверждённой программой и режимом работы.'),
            { before: 0, after: 120, line: 283 }
        )
    );

    // 7. Ознакомление с правилами
    paragraphs.push(
        buildParagraph(
            runBody('Мне сообщены время начала и окончания мероприятий, порядок регистрации и ухода ребёнка, правила поведения и контактные данные ответственных лиц.'),
            { before: 0, after: 140, line: 283 }
        )
    );

    // 8. Важная информация (ограничения)
    paragraphs.push(
        buildParagraph(
            runBody('Важная информация для безопасного участия ребёнка (аллергии, ограничения по физической нагрузке, иные обстоятельства, о которых школе необходимо знать):'),
            { before: 0, after: 100, line: 283 }
        )
    );
    paragraphs.push(
        buildParagraph(
            runField(restrictionsText, '________________________________________________________________'),
            { before: 0, after: 160, line: 276 }
        )
    );

    // 9. Доверенные лица
    paragraphs.push(
        buildParagraph(
            runBody('Разрешаю передавать ребёнка после окончания программы следующим лицам (Ф.И.О., контакт):'),
            { before: 0, after: 100, line: 283 }
        )
    );
    paragraphs.push(
        buildParagraph(
            runField(pickupText, '________________________________________________________________'),
            { before: 0, after: 160, line: 276 }
        )
    );

    // 10. Фото- и видеосъёмка
    paragraphs.push(
        buildParagraph(
            runBody('Фото- и видеосъёмка и публикация изображений ребёнка регулируются отдельным согласием, если такое согласие требуется. Настоящий документ сам по себе не является согласием на публикацию.'),
            { before: 0, after: 140, line: 283 }
        )
    );

    // 11. Дата
    const dateRuns = dateParts
        ? (
            runBody('Дата: «') +
            runField(dateParts.day, '___') +
            runBody('» ') +
            runField(dateParts.monthName, '__________') +
            runBody(' ') +
            runField(dateParts.year, '202__') +
            runBody(' г.')
        )
        : runBody('Дата: «___» __________ 202__ г.');
    paragraphs.push(
        buildParagraph(dateRuns, { before: 0, after: 140, line: 276 })
    );

    // 12. Подпись
    paragraphs.push(
        buildParagraph(
            runBody('Подпись родителя / законного представителя: ________________________'),
            { before: 0, after: 0, line: 276 }
        )
    );

    return paragraphs.join('');
}

function sortConsentsForPrint(rows) {
    return [...rows].sort((a, b) => {
        const clsA = String(a?.school_class || '').trim();
        const clsB = String(b?.school_class || '').trim();
        const clsCmp = clsA.localeCompare(clsB, 'ru', { numeric: true });
        if (clsCmp !== 0) return clsCmp;
        const childA = String(a?.child_full_name || '').trim();
        const childB = String(b?.child_full_name || '').trim();
        return childA.localeCompare(childB, 'ru');
    });
}

async function buildConsentsDocxBuffer(rows) {
    const templateBuf = Buffer.from(TEMPLATE_BASE64, 'base64');
    const zip = await JSZip.loadAsync(templateBuf);

    const originalDocXml = await zip.file('word/document.xml').async('string');
    const bodyOpenMatch = originalDocXml.match(/^[\s\S]*?<w:body>/);
    const sectPrMatch = originalDocXml.match(/<w:sectPr[\s\S]*?<\/w:sectPr>/);

    if (!bodyOpenMatch || !sectPrMatch) {
        throw new Error('Некорректная структура шаблона DOCX');
    }

    const sortedRows = sortConsentsForPrint(rows);
    const pagesXml = sortedRows.map((row, idx) => buildConsentPageXml(row, idx)).join('');
    const newDocXml = `${bodyOpenMatch[0]}${pagesXml}${sectPrMatch[0]}</w:body></w:document>`;

    zip.file('word/document.xml', newDocXml);

    return zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 }
    });
}

module.exports = {
    buildConsentsDocxBuffer,
    sortConsentsForPrint
};
