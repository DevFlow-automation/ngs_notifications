import { neon } from '@neondatabase/serverless';
import exceljs from 'exceljs';
import { authenticateRequest, sanitizeExcelCell } from '../lib/auth.js';
import { BOT_STATUS_LABELS, ensureBotStatusColumns } from '../lib/botStatus.js';
import {
    MESSAGE_TYPE_LABELS,
    buildParentProfilesMap,
    ensureMessageTables,
    formatChildrenText,
    formatDateTime
} from '../lib/messages.js';
import {
    CONSENT_FORM_KEY,
    ensureConsentTables,
    formatDateTimeExact,
    formatPickupPersonsText,
    parsePickupPersonsFromRow
} from '../lib/consent.js';
import { buildConsentsDocxBuffer } from '../lib/consentDocx.js';

const sql = neon(process.env.DATABASE_URL);

const STATUS_TRANSLATIONS = {
    "present": "Присутствует",
    "sick": "Болеет",
    "excused": "Уважительная причина",
    "unexcused": "Неуважительная причина",
    "late": "Опоздал"
};

function populateRepliesSheet(wsReplies, allMessages, profileMap, filters = {}) {
    wsReplies.columns = [
        { header: '№', key: 'num', width: 8 },
        { header: 'Дата и время', key: 'time', width: 20 },
        { header: 'ФИО Ребенка (Класс)', key: 'children', width: 38 },
        { header: 'Классы', key: 'classes', width: 14 },
        { header: 'ФИО Родителя', key: 'parent_name', width: 28 },
        { header: 'Телефон', key: 'phone', width: 20 },
        { header: 'Telegram ID', key: 'telegram_id', width: 16 },
        { header: 'Рассылка', key: 'broadcast', width: 36 },
        { header: 'Тип', key: 'type', width: 14 },
        { header: 'Сообщение / Файл', key: 'content', width: 52 },
        { header: 'Статус', key: 'status', width: 16 },
        { header: 'Ответ администратора', key: 'admin_reply', width: 42 },
        { header: 'Время ответа', key: 'admin_reply_time', width: 20 }
    ];
    wsReplies.getRow(1).font = { bold: true };

    const outboundByReplyId = new Map();
    const outboundByTgId = new Map();
    for (const m of allMessages) {
        if (m.direction !== 'out') continue;
        if (m.reply_to_message_id) {
            if (!outboundByReplyId.has(m.reply_to_message_id)) {
                outboundByReplyId.set(m.reply_to_message_id, []);
            }
            outboundByReplyId.get(m.reply_to_message_id).push(m);
        }
        const tgKey = String(m.telegram_id);
        if (!outboundByTgId.has(tgKey)) outboundByTgId.set(tgKey, []);
        outboundByTgId.get(tgKey).push(m);
    }

    const filterHistory = String(filters.history_id || 'all').trim();
    const filterClass = String(filters.school_class || 'all').trim();
    const filterStatus = String(filters.status || 'all').trim();
    const filterQuery = String(filters.q || '').trim().toLowerCase();

    let rowNum = 0;
    for (const m of allMessages) {
        if (m.direction !== 'in') continue;

        const tgKey = String(m.telegram_id);
        const profile = profileMap.get(tgKey) || null;

        let replies = [...(outboundByReplyId.get(m.id) || [])].reverse();
        if (replies.length === 0) {
            const msgTs = new Date(m.created_at).getTime();
            const parentOut = (outboundByTgId.get(tgKey) || [])
                .filter(r => new Date(r.created_at).getTime() >= msgTs)
                .reverse();
            if (parentOut.length > 0) replies = [parentOut[parentOut.length - 1]];
        }
        const answered = replies.length > 0;

        if (filterHistory === 'none' && m.history_id != null) continue;
        if (filterHistory !== 'all' && filterHistory !== 'none' && String(m.history_id || '') !== filterHistory) {
            continue;
        }
        if (filterClass !== 'all') {
            if (filterClass === 'unregistered') {
                if (profile) continue;
            } else if (!profile || !profile.classes.includes(filterClass)) {
                continue;
            }
        }
        if (filterStatus === 'unread' && m.is_read) continue;
        if (filterStatus === 'unanswered' && answered) continue;
        if (filterStatus === 'answered' && !answered) continue;

        const childrenText = formatChildrenText(profile);
        const classesText = profile && profile.classes.length > 0 ? profile.classes.join(', ') : '—';
        const parentName = profile?.parent_full_name || m.sender_tg_name || `Telegram ID ${tgKey}`;
        const phone = profile?.phone || '';
        const typeLabel = MESSAGE_TYPE_LABELS[m.message_type] || 'Сообщение';

        const contentParts = [];
        if (m.message_text) contentParts.push(m.message_text);
        if (m.file_id) {
            contentParts.push(`[${typeLabel}${m.file_name ? `: ${m.file_name}` : ''}]`);
        }
        const contentText = contentParts.join('\n') || `[${typeLabel}]`;

        if (filterQuery) {
            const haystack = `${childrenText} ${classesText} ${parentName} ${phone} ${tgKey} ${contentText} ${m.history_text || ''}`.toLowerCase();
            if (!haystack.includes(filterQuery)) continue;
        }

        const broadcastText = m.history_id
            ? `#${m.history_id}: ${(m.history_text || '').slice(0, 80)}`
            : 'Прямое сообщение в бот';

        const statusLabel = answered ? 'Отвечено' : (m.is_read ? 'Прочитано' : 'Новое');
        const adminReplyText = replies.map(r => {
            const parts = [];
            if (r.message_text) parts.push(r.message_text);
            if (r.file_id) {
                const rType = MESSAGE_TYPE_LABELS[r.message_type] || 'Файл';
                parts.push(`[${rType}${r.file_name ? `: ${r.file_name}` : ''}]`);
            }
            return parts.join('\n');
        }).filter(Boolean).join('\n---\n');
        const adminReplyTime = replies.length > 0 ? formatDateTime(replies[replies.length - 1].created_at) : '';

        rowNum++;
        wsReplies.addRow({
            num: rowNum,
            time: formatDateTime(m.created_at),
            children: sanitizeExcelCell(childrenText),
            classes: sanitizeExcelCell(classesText),
            parent_name: sanitizeExcelCell(parentName),
            phone: sanitizeExcelCell(phone),
            telegram_id: tgKey,
            broadcast: sanitizeExcelCell(broadcastText),
            type: typeLabel,
            content: sanitizeExcelCell(contentText),
            status: statusLabel,
            admin_reply: sanitizeExcelCell(adminReplyText),
            admin_reply_time: adminReplyTime
        });
    }
}

function filterConsentRows(rows, filters = {}) {
    const filterClass = String(filters.school_class || 'all').trim();
    const filterQuery = String(filters.q || '').trim().toLowerCase();

    const matched = [];
    for (const r of rows) {
        const pickupList = parsePickupPersonsFromRow(r);
        const pickupFormatted = formatPickupPersonsText(pickupList) || r.pickup_persons || '';

        if (filterClass !== 'all' && String(r.school_class || '').trim() !== filterClass) {
            continue;
        }
        if (filterQuery) {
            const haystack = `${r.parent_full_name || ''} ${r.phone || ''} ${r.child_full_name || ''} ${r.school_class || ''} ${r.restrictions || ''} ${pickupFormatted} ${r.telegram_id || ''} ${r.tg_username || ''}`.toLowerCase();
            if (!haystack.includes(filterQuery)) continue;
        }
        matched.push({ row: r, pickupFormatted });
    }
    return matched;
}

function populateConsentsSheet(ws, rows, filters = {}) {
    ws.columns = [
        { header: '№', key: 'num', width: 8 },
        { header: 'ID согласия', key: 'consent_id', width: 13 },
        { header: 'ФИО родителя', key: 'parent_full_name', width: 32 },
        { header: 'Контактный телефон', key: 'phone', width: 20 },
        { header: 'ФИО ученика', key: 'child_full_name', width: 32 },
        { header: 'Класс', key: 'school_class', width: 10 },
        { header: 'Ограничения (аллергия, физ. нагрузки и др.)', key: 'restrictions', width: 42 },
        { header: 'Разрешено передавать (Ф.И.О. — Контакт)', key: 'pickup_persons', width: 44 },
        { header: 'Подтверждение (Зимняя школа)', key: 'confirmed', width: 28 },
        { header: 'Время подтверждения', key: 'confirmed_at', width: 22 },
        { header: 'Telegram ID', key: 'telegram_id', width: 16 },
        { header: 'Telegram @username', key: 'tg_username', width: 20 },
        { header: 'IP-адрес', key: 'ip_address', width: 18 },
        { header: 'Версия соглашения', key: 'version', width: 26 },
        { header: 'Дата заполнения', key: 'created_at', width: 20 },
        { header: 'Обновлено', key: 'updated_at', width: 20 }
    ];
    ws.getRow(1).font = { bold: true };

    const filtered = filterConsentRows(rows, filters);

    let rowNum = 0;
    for (const { row: r, pickupFormatted } of filtered) {
        rowNum++;
        ws.addRow({
            num: rowNum,
            consent_id: r.id,
            parent_full_name: sanitizeExcelCell(r.parent_full_name),
            phone: sanitizeExcelCell(r.phone),
            child_full_name: sanitizeExcelCell(r.child_full_name),
            school_class: sanitizeExcelCell(r.school_class),
            restrictions: sanitizeExcelCell(r.restrictions || 'Нет'),
            pickup_persons: sanitizeExcelCell(pickupFormatted || 'Не указаны'),
            confirmed: r.consent_confirmed ? 'Подтверждено родителем' : 'Не отмечено',
            confirmed_at: r.consent_confirmed ? formatDateTimeExact(r.consent_confirmed_at || r.updated_at) : '',
            telegram_id: String(r.telegram_id || ''),
            tg_username: sanitizeExcelCell(r.tg_username ? `@${r.tg_username}` : ''),
            ip_address: sanitizeExcelCell(r.ip_address || ''),
            version: sanitizeExcelCell(r.consent_text_version || ''),
            created_at: formatDateTime(r.created_at),
            updated_at: formatDateTime(r.updated_at)
        });
    }
}

export default async function handler(req, res) {
    if (req.method !== 'GET') return res.status(405).send('Method Not Allowed');

    const auth = authenticateRequest(req, { allowExportToken: true });
    if (!auth.authenticated) {
        return res.status(401).send("<h1>Требуется авторизация</h1>");
    }

    const isAdmin = auth.role === 'admin';
    const scope = String(req.query?.scope || 'all').trim();

    if (scope === 'consents') {
        if (!isAdmin) {
            return res.status(403).send("<h1>Доступ только для администраторов</h1>");
        }
        try {
            await ensureConsentTables(sql);
            const rows = await sql`
                SELECT
                    id,
                    telegram_id,
                    parent_full_name,
                    phone,
                    child_full_name,
                    school_class,
                    restrictions,
                    pickup_persons,
                    pickup_persons_json,
                    consent_confirmed,
                    consent_confirmed_at,
                    consent_text_version,
                    tg_username,
                    ip_address,
                    created_at,
                    updated_at
                FROM consent_forms
                WHERE form_key = ${CONSENT_FORM_KEY}
                ORDER BY school_class, child_full_name, updated_at DESC
            `;

            const format = String(req.query?.format || 'xlsx').trim().toLowerCase();
            const consentFilters = {
                school_class: req.query?.school_class,
                q: req.query?.q
            };

            if (format === 'docx') {
                const filteredRows = filterConsentRows(rows, consentFilters).map(item => item.row);
                if (filteredRows.length === 0) {
                    return res.status(404).send('<h1>Нет заполненных согласий для выгрузки по выбранным фильтрам</h1>');
                }

                const buffer = await buildConsentsDocxBuffer(filteredRows);
                const filterClass = String(req.query?.school_class || 'all').trim();
                const safeClassSuffix = filterClass && filterClass !== 'all'
                    ? `_${filterClass.replace(/[^0-9A-Za-zА-Яа-яЁё_-]/g, '')}`
                    : '';
                const utf8Filename = `Согласия_родителей_Зимняя_школа_2026-2027${safeClassSuffix}.docx`;
                const asciiFilename = 'consents_winter_school_2026-2027.docx';

                res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
                res.setHeader(
                    'Content-Disposition',
                    `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(utf8Filename)}`
                );
                return res.status(200).send(buffer);
            }

            const workbook = new exceljs.Workbook();
            const ws = workbook.addWorksheet('Согласия (21.12-17.01)');
            populateConsentsSheet(ws, rows, consentFilters);

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', 'attachment; filename="consent_forms_dec21_jan17.xlsx"');
            const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
            return res.status(200).send(buffer);
        } catch (error) {
            console.error('Ошибка экспорта согласий:', error);
            return res.status(500).send('<h1>Ошибка сервера при генерации файла согласий</h1>');
        }
    }

    if (scope === 'messages') {
        if (!isAdmin) {
            return res.status(403).send("<h1>Доступ только для администраторов</h1>");
        }
        try {
            await ensureMessageTables(sql);
            const [parents, allMessages] = await Promise.all([
                sql`SELECT telegram_id, parent_full_name, child_full_name, school_class, phone, email, student_status FROM parents ORDER BY school_class, child_full_name`,
                sql`
                    SELECT
                        pm.id,
                        pm.telegram_id,
                        pm.direction,
                        pm.history_id,
                        pm.reply_to_message_id,
                        pm.sender_tg_name,
                        pm.message_type,
                        pm.message_text,
                        pm.file_id,
                        pm.file_name,
                        pm.is_read,
                        pm.created_at,
                        h.message_text AS history_text
                    FROM parent_messages pm
                    LEFT JOIN history h ON h.id = pm.history_id
                    ORDER BY pm.created_at DESC
                `
            ]);

            const profileMap = buildParentProfilesMap(parents);
            const workbook = new exceljs.Workbook();
            const wsReplies = workbook.addWorksheet('Ответы родителей');
            populateRepliesSheet(wsReplies, allMessages, profileMap, {
                history_id: req.query?.history_id,
                school_class: req.query?.school_class,
                status: req.query?.status,
                q: req.query?.q
            });

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', 'attachment; filename="parent_replies.xlsx"');
            const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
            return res.status(200).send(buffer);
        } catch (error) {
            console.error('Ошибка экспорта ответов Excel:', error);
            return res.status(500).send('<h1>Ошибка сервера при генерации Excel</h1>');
        }
    }

    // Проверка прав: общий экспорт доступен только админам и завучам
    if (!isAdmin && auth.role !== 'deputy') {
        return res.status(403).send("<h1>Нет доступа</h1>");
    }

    try {
        await ensureBotStatusColumns(sql);
        if (isAdmin) {
            await ensureMessageTables(sql);
        }

        // 1. Запрашиваем данные из базы Neon
        const parents = await sql`SELECT * FROM parents ORDER BY school_class, parent_full_name`;

        // Получаем историю сразу с подсчетом подтверждений (ack_count)
        const history = await sql`
            SELECT
                m.id,
                m.recipient_id,
                m.message_text,
                m.photo_file_id,
                m.timestamp,
                (SELECT COUNT(id) FROM acknowledgments a WHERE a.history_id = m.id) as ack_count
            FROM history m
            ORDER BY m.timestamp DESC
        `;

        // 2. Создаем новую Excel книгу
        const workbook = new exceljs.Workbook();

        // --- ЛИСТ 1: База родителей ---
        const wsParents = workbook.addWorksheet('База родителей');

        const parentColumns = [
            { header: 'ID', key: 'id', width: 10 },
            { header: 'Telegram ID', key: 'telegram_id', width: 15 },
            { header: 'ФИО Родителя', key: 'parent_full_name', width: 30 },
            { header: 'ФИО Ребенка', key: 'child_full_name', width: 30 },
            { header: 'Класс', key: 'school_class', width: 10 },
            { header: 'Email', key: 'email', width: 25 },
            { header: 'Телефон', key: 'phone', width: 20 },
            { header: 'Адрес', key: 'address', width: 35 },
            { header: 'Статус', key: 'status', width: 20 }
        ];
        if (isAdmin) {
            parentColumns.push({ header: 'Статус бота', key: 'bot_status', width: 22 });
        }
        wsParents.columns = parentColumns;
        wsParents.getRow(1).font = { bold: true };

        parents.forEach(p => {
            const row = {
                id: p.id,
                telegram_id: String(p.telegram_id),
                parent_full_name: sanitizeExcelCell(p.parent_full_name),
                child_full_name: sanitizeExcelCell(p.child_full_name),
                school_class: sanitizeExcelCell(p.school_class),
                email: sanitizeExcelCell(p.email),
                phone: sanitizeExcelCell(p.phone),
                address: sanitizeExcelCell(p.address),
                status: STATUS_TRANSLATIONS[p.student_status] || "Неизвестно"
            };
            if (isAdmin) {
                row.bot_status = BOT_STATUS_LABELS[p.bot_status || 'unknown'] || 'Не проверен';
            }
            wsParents.addRow(row);
        });

        // --- ЛИСТ 2: История рассылок ---
        const wsHistory = workbook.addWorksheet('История рассылок');
        wsHistory.columns = [
            { header: 'ID Отправки', key: 'id', width: 15 },
            { header: 'Дата и время', key: 'time', width: 20 },
            { header: 'Получатель(и)', key: 'target', width: 30 },
            { header: 'Текст сообщения', key: 'text', width: 60 },
            { header: 'Кол-во подтверждений', key: 'ack_count', width: 25 }
        ];
        wsHistory.getRow(1).font = { bold: true };

        const parentMap = new Map();
        parents.forEach(p => parentMap.set(String(p.telegram_id), p));

        history.forEach(msg => {
            const timeStr = formatDateTime(msg.timestamp);
            let targetDisplay = msg.recipient_id;
            if (targetDisplay === 'all') targetDisplay = "Всем родителям";
            else if (targetDisplay === 'sick') targetDisplay = "Всем болеющим";
            else if (targetDisplay === 'excused') targetDisplay = "Отсутствующим (уваж.)";
            else if (targetDisplay === 'unexcused') targetDisplay = "Отсутствующим (неуваж.)";
            else if (targetDisplay === 'late') targetDisplay = "Опоздавшим";
            else if (!isNaN(targetDisplay)) {
                const p = parentMap.get(String(targetDisplay));
                if (p) {
                    targetDisplay = `${p.parent_full_name} (Класс ${p.school_class})`;
                } else {
                    targetDisplay = `ID: ${targetDisplay}`;
                }
            } else {
                targetDisplay = `Класс ${targetDisplay}`;
            }

            const historyText = msg.photo_file_id
                ? (msg.message_text ? `[Изображение]\n${msg.message_text}` : '[Изображение]')
                : msg.message_text;

            wsHistory.addRow({
                id: msg.id,
                time: timeStr,
                target: sanitizeExcelCell(targetDisplay),
                text: sanitizeExcelCell(historyText),
                ack_count: Number(msg.ack_count)
            });
        });

        // --- ЛИСТ 3: Ответы родителей и ЛИСТ 4: Согласия (только для админа) ---
        if (isAdmin) {
            await ensureConsentTables(sql);
            const [allMessages, consentRows] = await Promise.all([
                sql`
                    SELECT
                        pm.id,
                        pm.telegram_id,
                        pm.direction,
                        pm.history_id,
                        pm.reply_to_message_id,
                        pm.sender_tg_name,
                        pm.message_type,
                        pm.message_text,
                        pm.file_id,
                        pm.file_name,
                        pm.is_read,
                        pm.created_at,
                        h.message_text AS history_text
                    FROM parent_messages pm
                    LEFT JOIN history h ON h.id = pm.history_id
                    ORDER BY pm.created_at DESC
                `,
                sql`
                    SELECT
                        id,
                        telegram_id,
                        parent_full_name,
                        phone,
                        child_full_name,
                        school_class,
                        restrictions,
                        pickup_persons,
                        pickup_persons_json,
                        consent_confirmed,
                        consent_confirmed_at,
                        consent_text_version,
                        tg_username,
                        ip_address,
                        created_at,
                        updated_at
                    FROM consent_forms
                    WHERE form_key = ${CONSENT_FORM_KEY}
                    ORDER BY school_class, child_full_name, updated_at DESC
                `
            ]);
            const profileMap = buildParentProfilesMap(parents);
            const wsReplies = workbook.addWorksheet('Ответы родителей');
            populateRepliesSheet(wsReplies, allMessages, profileMap);

            const wsConsents = workbook.addWorksheet('Согласия (21.12-17.01)');
            populateConsentsSheet(wsConsents, consentRows);
        }

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="school_database_and_history.xlsx"');

        const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
        return res.status(200).send(buffer);
    } catch (error) {
        console.error("Ошибка экспорта Excel:", error);
        return res.status(500).send("<h1>Ошибка сервера при генерации Excel</h1>");
    }
}
