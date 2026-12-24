import { neon } from '@neondatabase/serverless';
import { Api, InputFile } from 'grammy';
import { ADMIN_IDS, DEPUTY_IDS, TEACHERS, authenticateRequest } from '../lib/auth.js';
import { classifyTelegramError, updateBotStatusSingle } from '../lib/botStatus.js';
import {
    MESSAGE_TYPE_LABELS,
    buildParentProfilesMap,
    ensureMessageTables,
    formatDateTime
} from '../lib/messages.js';
import {
    CONSENT_FORM_KEY,
    CONSENT_FORM_SUBTITLE,
    CONSENT_FORM_TITLE,
    ensureConsentTables,
    formatDateTimeExact,
    formatPickupPersonsText,
    parsePickupPersonsFromRow
} from '../lib/consent.js';

const sql = neon(process.env.DATABASE_URL);
const tgApi = process.env.BOT_TOKEN ? new Api(process.env.BOT_TOKEN) : null;
const tgNameCache = new Map();

const SAFE_INLINE_MIME_PREFIXES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'audio/', 'video/'];
const SAFE_INLINE_MIMES = new Set(['application/pdf']);
const MAX_PROXY_BYTES = 4.2 * 1024 * 1024; // Запас под лимит 4.5 МБ на ответ Vercel Serverless
const MAX_UPLOAD_BYTES = 3.2 * 1024 * 1024; // Декодированный лимит вложения в ответе админа

function isSendablePhotoBuffer(buf, mime) {
    if (!buf || buf.length < 12) return false;
    const m = String(mime || '').toLowerCase();
    if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(m)) return false;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
    if (
        buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
        buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) return true; // WEBP
    return false;
}

function parseReplyFilePayload(rawDataUrl, rawName, rawMime) {
    if (!rawDataUrl) return null;
    const str = String(rawDataUrl).trim();
    if (!str) return null;

    const match = /^data:([^;,\s]*);base64,([A-Za-z0-9+/=\s]+)$/i.exec(str);
    if (!match) {
        return { error: 'Некорректный формат файла' };
    }

    const mime = (match[1] || rawMime || 'application/octet-stream').toLowerCase().trim() || 'application/octet-stream';
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (buffer.length === 0) {
        return { error: 'Файл пустой' };
    }
    if (buffer.length > MAX_UPLOAD_BYTES) {
        return { error: 'Файл слишком большой (максимум 3.2 МБ)' };
    }

    const safeName = String(rawName || 'file')
        .replace(/[/\\:*?"<>|\r\n]/g, '_')
        .trim()
        .slice(0, 120) || 'file';

    const asPhoto = isSendablePhotoBuffer(buffer, mime);
    return { buffer, filename: safeName, mime, asPhoto };
}

async function getTelegramName(userId) {
    if (!tgApi || !userId) return null;
    if (tgNameCache.has(userId)) return tgNameCache.get(userId);
    try {
        const chat = await tgApi.getChat(userId);
        const fullName = [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim();
        const name = fullName || (chat.username ? `@${chat.username}` : null);
        if (name) tgNameCache.set(userId, name);
        return name;
    } catch {
        return null;
    }
}

function isSafeInlineMime(mime) {
    if (!mime) return false;
    const lower = String(mime).toLowerCase().split(';')[0].trim();
    if (SAFE_INLINE_MIMES.has(lower)) return true;
    return SAFE_INLINE_MIME_PREFIXES.some(prefix => lower.startsWith(prefix));
}

async function handleFileProxy(req, res) {
    const auth = authenticateRequest(req, { allowExportToken: true });
    if (!auth.authenticated) return res.status(401).send('Требуется авторизация');
    if (auth.role !== 'admin') return res.status(403).send('Доступ только для администраторов');
    if (!tgApi || !process.env.BOT_TOKEN) return res.status(500).send('BOT_TOKEN не настроен');

    const messageId = parseInt(String(req.query?.message_id || ''), 10);
    const historyId = parseInt(String(req.query?.history_id || ''), 10);
    const hasMessageId = Number.isInteger(messageId) && messageId > 0;
    const hasHistoryId = Number.isInteger(historyId) && historyId > 0;
    if (!hasMessageId && !hasHistoryId) {
        return res.status(400).send('Некорректный ID файла');
    }

    try {
        await ensureMessageTables(sql);
        let record = null;
        if (hasMessageId) {
            const rows = await sql`
                SELECT file_id, file_name, mime_type, message_type
                FROM parent_messages
                WHERE id = ${messageId} AND file_id IS NOT NULL
                LIMIT 1
            `;
            record = rows[0] || null;
        } else {
            const rows = await sql`
                SELECT photo_file_id AS file_id
                FROM history
                WHERE id = ${historyId} AND photo_file_id IS NOT NULL
                LIMIT 1
            `;
            if (rows[0]) {
                record = {
                    file_id: rows[0].file_id,
                    file_name: `broadcast_${historyId}.jpg`,
                    mime_type: 'image/jpeg',
                    message_type: 'photo'
                };
            }
        }

        if (!record) {
            return res.status(404).send('Файл не найден');
        }

        const tgFile = await tgApi.getFile(record.file_id);
        if (!tgFile?.file_path) {
            return res.status(404).send('Файл недоступен в Telegram');
        }
        if (tgFile.file_size && tgFile.file_size > MAX_PROXY_BYTES) {
            return res.status(413).send('Файл слишком большой (> 4 МБ) для прямой загрузки через WebApp.');
        }

        const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${tgFile.file_path}`;
        const upstream = await fetch(fileUrl);
        if (!upstream.ok) {
            return res.status(502).send('Не удалось скачать файл из Telegram');
        }

        const arrayBuf = await upstream.arrayBuffer();
        const buffer = Buffer.from(arrayBuf);
        if (buffer.length > MAX_PROXY_BYTES) {
            return res.status(413).send('Файл слишком большой (> 4 МБ) для прямой загрузки через WebApp.');
        }

        const rawMime = record.mime_type || upstream.headers.get('content-type') || 'application/octet-stream';
        const forceDownload = req.query?.download === '1' || !isSafeInlineMime(rawMime);
        const fallbackId = hasMessageId ? messageId : historyId;
        const fileName = String(record.file_name || `file_${fallbackId}`).replace(/[\r\n"]/g, '_');
        const encodedName = encodeURIComponent(fileName);

        res.setHeader('Content-Type', rawMime);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.setHeader(
            'Content-Disposition',
            `${forceDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodedName}`
        );

        return res.status(200).send(buffer);
    } catch (error) {
        console.error('Ошибка проксирования файла Telegram:', error);
        return res.status(500).send('Ошибка загрузки файла');
    }
}

async function handleInboxGet(req, res, auth) {
    if (auth.role !== 'admin') {
        return res.status(403).json({ error: 'Доступ к ответам только для администраторов' });
    }

    try {
        await ensureMessageTables(sql);

        // Загрузка полной переписки с одним родителем (для модального окна ответа)
        const threadTgId = String(req.query?.telegram_id || '').trim();
        if (threadTgId) {
            if (!/^\d{5,15}$/.test(threadTgId)) {
                return res.status(400).json({ error: 'Некорректный Telegram ID' });
            }

            const [parentRows, threadRows] = await Promise.all([
                sql`
                    SELECT telegram_id, parent_full_name, child_full_name, school_class, phone, email, student_status
                    FROM parents
                    WHERE telegram_id = ${threadTgId}
                    ORDER BY school_class, child_full_name
                `,
                sql`
                    SELECT
                        pm.id,
                        pm.telegram_id,
                        pm.direction,
                        pm.history_id,
                        pm.reply_to_message_id,
                        pm.sender_tg_name,
                        pm.sender_tg_username,
                        pm.message_type,
                        pm.message_text,
                        pm.file_id,
                        pm.file_name,
                        pm.mime_type,
                        pm.is_read,
                        pm.created_at,
                        h.message_text AS history_text
                    FROM parent_messages pm
                    LEFT JOIN history h ON h.id = pm.history_id
                    WHERE pm.telegram_id = ${threadTgId}
                    ORDER BY pm.created_at DESC
                    LIMIT 100
                `
            ]);

            const profileMap = buildParentProfilesMap(parentRows);
            const profile = profileMap.get(threadTgId) || null;
            const latestInbound = threadRows.find(r => r.direction === 'in');

            const messages = threadRows.reverse().map(m => ({
                id: m.id,
                direction: m.direction,
                history_id: m.history_id || null,
                history_snippet: m.history_text
                    ? (m.history_text.length > 90 ? `${m.history_text.slice(0, 90)}…` : m.history_text)
                    : null,
                message_type: m.message_type,
                message_type_label: MESSAGE_TYPE_LABELS[m.message_type] || 'Сообщение',
                message_text: m.message_text || '',
                has_file: Boolean(m.file_id),
                file_name: m.file_name || null,
                mime_type: m.mime_type || null,
                is_read: Boolean(m.is_read),
                created_at: m.created_at,
                time: formatDateTime(m.created_at)
            }));

            return res.status(200).json({
                parent: {
                    telegram_id: threadTgId,
                    registered: Boolean(profile),
                    parent_full_name: profile?.parent_full_name || latestInbound?.sender_tg_name || `Telegram ID ${threadTgId}`,
                    phone: profile?.phone || '',
                    children: profile?.children || [],
                    classes: profile?.classes || [],
                    sender_tg_name: latestInbound?.sender_tg_name || '',
                    sender_tg_username: latestInbound?.sender_tg_username || ''
                },
                messages
            });
        }

        // Общий список входящих ответов + метаданные для фильтров
        const [allMessages, parentRows, unreadRows, broadcasts] = await Promise.all([
            sql`
                SELECT
                    pm.id,
                    pm.telegram_id,
                    pm.direction,
                    pm.history_id,
                    pm.reply_to_message_id,
                    pm.sender_admin_id,
                    pm.sender_tg_name,
                    pm.sender_tg_username,
                    pm.message_type,
                    pm.message_text,
                    pm.file_id,
                    pm.file_name,
                    pm.mime_type,
                    pm.is_read,
                    pm.created_at,
                    h.message_text AS history_text,
                    h.timestamp AS history_timestamp
                FROM parent_messages pm
                LEFT JOIN history h ON h.id = pm.history_id
                ORDER BY pm.created_at DESC
                LIMIT 500
            `,
            sql`
                SELECT telegram_id, parent_full_name, child_full_name, school_class, phone, email, student_status
                FROM parents
                ORDER BY school_class, child_full_name
            `,
            sql`
                SELECT
                    COUNT(*) FILTER (WHERE direction = 'in' AND is_read = FALSE)::int AS unread_count,
                    COUNT(*) FILTER (WHERE direction = 'in')::int AS total_incoming
                FROM parent_messages
            `,
            sql`
                SELECT
                    h.id,
                    h.recipient_id,
                    h.message_text,
                    h.photo_file_id,
                    h.request_reply,
                    h.timestamp,
                    (SELECT COUNT(*)::int FROM parent_messages pm WHERE pm.history_id = h.id AND pm.direction = 'in') AS replies_count
                FROM history h
                WHERE h.request_reply = TRUE
                   OR EXISTS (SELECT 1 FROM parent_messages pm WHERE pm.history_id = h.id AND pm.direction = 'in')
                ORDER BY h.timestamp DESC
                LIMIT 30
            `
        ]);

        const profileMap = buildParentProfilesMap(parentRows);

        const outboundByReplyId = new Map();
        const outboundByTgId = new Map();

        for (const m of allMessages) {
            if (m.direction !== 'out') continue;
            const replyObj = {
                id: m.id,
                text: m.message_text || '',
                message_type: m.message_type || 'text',
                message_type_label: MESSAGE_TYPE_LABELS[m.message_type] || 'Сообщение',
                has_file: Boolean(m.file_id),
                file_name: m.file_name || null,
                mime_type: m.mime_type || null,
                created_at: m.created_at,
                time: formatDateTime(m.created_at)
            };
            if (m.reply_to_message_id) {
                if (!outboundByReplyId.has(m.reply_to_message_id)) {
                    outboundByReplyId.set(m.reply_to_message_id, []);
                }
                outboundByReplyId.get(m.reply_to_message_id).push(replyObj);
            }
            const tgKey = String(m.telegram_id);
            if (!outboundByTgId.has(tgKey)) outboundByTgId.set(tgKey, []);
            outboundByTgId.get(tgKey).push(replyObj);
        }

        const classSet = new Set();
        const items = [];

        for (const m of allMessages) {
            if (m.direction !== 'in') continue;
            const tgKey = String(m.telegram_id);
            const profile = profileMap.get(tgKey) || null;
            if (profile) {
                profile.classes.forEach(c => classSet.add(c));
            }

            // Привязываем явные ответы админа на это сообщение или самый свежий ответ админа этому родителю после сообщения
            let replies = [...(outboundByReplyId.get(m.id) || [])].reverse();
            if (replies.length === 0) {
                const msgTs = new Date(m.created_at).getTime();
                const parentOutbound = (outboundByTgId.get(tgKey) || [])
                    .filter(r => new Date(r.created_at).getTime() >= msgTs)
                    .reverse();
                if (parentOutbound.length > 0) {
                    replies = [parentOutbound[parentOutbound.length - 1]];
                }
            }

            const rawHistText = m.history_text ? String(m.history_text).trim() : '';
            items.push({
                id: m.id,
                telegram_id: tgKey,
                registered: Boolean(profile),
                parent_full_name: profile?.parent_full_name || m.sender_tg_name || `Telegram ID ${tgKey}`,
                phone: profile?.phone || '',
                children: profile?.children || [],
                classes: profile?.classes || [],
                sender_tg_name: m.sender_tg_name || '',
                sender_tg_username: m.sender_tg_username || '',
                history_id: m.history_id || null,
                history_snippet: rawHistText
                    ? (rawHistText.length > 100 ? `${rawHistText.slice(0, 100)}…` : rawHistText)
                    : null,
                history_time: m.history_timestamp ? formatDateTime(m.history_timestamp) : null,
                message_type: m.message_type,
                message_type_label: MESSAGE_TYPE_LABELS[m.message_type] || 'Сообщение',
                message_text: m.message_text || '',
                has_file: Boolean(m.file_id),
                file_name: m.file_name || null,
                mime_type: m.mime_type || null,
                is_read: Boolean(m.is_read),
                answered: replies.length > 0,
                admin_replies: replies,
                created_at: m.created_at,
                time: formatDateTime(m.created_at)
            });
        }

        const sortedClasses = [...classSet].sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));
        const formattedBroadcasts = broadcasts.map(b => {
            const rawText = String(b.message_text || '').trim();
            const snippet = rawText
                ? (b.photo_file_id ? `🖼️ ${rawText}` : rawText)
                : (b.photo_file_id ? '🖼️ [Изображение]' : 'Рассылка');
            return {
                id: b.id,
                snippet: snippet.length > 70 ? `${snippet.slice(0, 70)}…` : snippet,
                time: formatDateTime(b.timestamp),
                replies_count: Number(b.replies_count || 0),
                request_reply: Boolean(b.request_reply)
            };
        });

        return res.status(200).json({
            messages: items,
            unread_count: Number(unreadRows[0]?.unread_count || 0),
            total_incoming: Number(unreadRows[0]?.total_incoming || 0),
            classes: sortedClasses,
            broadcasts: formattedBroadcasts
        });
    } catch (error) {
        console.error('Ошибка загрузки входящих ответов:', error);
        return res.status(500).json({ error: 'Ошибка загрузки входящих сообщений' });
    }
}

async function handleInboxPost(req, res, auth) {
    if (auth.role !== 'admin') {
        return res.status(403).json({ status: 'error', message: 'Доступ только для администраторов' });
    }

    const action = String(req.body?.action || '').trim();

    try {
        await ensureMessageTables(sql);

        if (action === 'delete_consent') {
            await ensureConsentTables(sql);
            const consentId = parseInt(String(req.body?.id || ''), 10);
            if (!Number.isInteger(consentId) || consentId <= 0) {
                return res.status(400).json({ status: 'error', message: 'Некорректный ID записи' });
            }
            await sql`
                DELETE FROM consent_forms
                WHERE id = ${consentId} AND form_key = ${CONSENT_FORM_KEY}
            `;
            const countRows = await sql`
                SELECT COUNT(*)::int AS cnt
                FROM consent_forms
                WHERE form_key = ${CONSENT_FORM_KEY}
            `;
            return res.status(200).json({
                status: 'success',
                total: Number(countRows[0]?.cnt || 0)
            });
        }

        if (action === 'delete') {
            const messageId = parseInt(String(req.body?.message_id || ''), 10);
            const tgId = String(req.body?.telegram_id || '').trim();

            if (Number.isInteger(messageId) && messageId > 0) {
                await sql`DELETE FROM parent_messages WHERE id = ${messageId}`;
            } else if (/^\d{5,15}$/.test(tgId)) {
                await sql`DELETE FROM parent_messages WHERE telegram_id = ${tgId}`;
            } else {
                return res.status(400).json({ status: 'error', message: 'Не указан ID сообщения или диалога' });
            }

            const rows = await sql`
                SELECT COUNT(*)::int AS cnt FROM parent_messages WHERE direction = 'in' AND is_read = FALSE
            `;
            return res.status(200).json({ status: 'success', unread_count: Number(rows[0]?.cnt || 0) });
        }

        if (action === 'mark_read') {
            const markAll = Boolean(req.body?.all);
            const messageId = parseInt(String(req.body?.message_id || ''), 10);
            const tgId = String(req.body?.telegram_id || '').trim();

            if (markAll) {
                await sql`UPDATE parent_messages SET is_read = TRUE WHERE direction = 'in' AND is_read = FALSE`;
            } else if (Number.isInteger(messageId) && messageId > 0) {
                await sql`UPDATE parent_messages SET is_read = TRUE WHERE id = ${messageId} AND direction = 'in'`;
            } else if (/^\d{5,15}$/.test(tgId)) {
                await sql`UPDATE parent_messages SET is_read = TRUE WHERE telegram_id = ${tgId} AND direction = 'in'`;
            } else {
                return res.status(400).json({ status: 'error', message: 'Не указаны параметры mark_read' });
            }

            const rows = await sql`
                SELECT COUNT(*)::int AS cnt FROM parent_messages WHERE direction = 'in' AND is_read = FALSE
            `;
            return res.status(200).json({ status: 'success', unread_count: Number(rows[0]?.cnt || 0) });
        }

        if (action === 'reply') {
            if (!tgApi) {
                return res.status(500).json({ status: 'error', message: 'BOT_TOKEN не настроен' });
            }

            const telegramId = String(req.body?.telegram_id || '').trim();
            const text = String(req.body?.text || '').trim();
            const parsedFile = parseReplyFilePayload(req.body?.file_base64, req.body?.file_name, req.body?.file_mime);
            if (parsedFile?.error) {
                return res.status(400).json({ status: 'error', message: parsedFile.error });
            }
            const hasFile = Boolean(parsedFile);

            const replyToMsgId = parseInt(String(req.body?.reply_to_message_id || ''), 10);
            const validReplyToId = Number.isInteger(replyToMsgId) && replyToMsgId > 0 ? replyToMsgId : null;
            const rawHistoryId = parseInt(String(req.body?.history_id || ''), 10);
            let historyId = Number.isInteger(rawHistoryId) && rawHistoryId > 0 ? rawHistoryId : null;

            if (!/^\d{5,15}$/.test(telegramId)) {
                return res.status(400).json({ status: 'error', message: 'Некорректный Telegram ID получателя' });
            }
            if (!hasFile && (!text || text.length > 3900)) {
                return res.status(400).json({ status: 'error', message: 'Введите текст ответа или прикрепите файл' });
            }
            if (hasFile && text.length > 3900) {
                return res.status(400).json({ status: 'error', message: 'Текст ответа не должен превышать 3900 символов' });
            }

            let origTelegramMessageId = null;
            if (validReplyToId) {
                const origRows = await sql`
                    SELECT telegram_message_id, history_id
                    FROM parent_messages
                    WHERE id = ${validReplyToId} AND telegram_id = ${telegramId}
                    LIMIT 1
                `;
                if (origRows.length > 0) {
                    origTelegramMessageId = origRows[0].telegram_message_id;
                    if (!historyId && origRows[0].history_id) {
                        historyId = origRows[0].history_id;
                    }
                }
            }

            const outgoingText = text
                ? `📩 Ответ администрации школы:\n\n${text}`
                : '📩 Ответ администрации школы:';

            const replyOpts = origTelegramMessageId
                ? { reply_parameters: { message_id: Number(origTelegramMessageId), allow_sending_without_reply: true } }
                : {};

            let sent = null;
            let savedMessageType = 'text';
            let savedFileId = null;
            let savedFileName = null;
            let savedMimeType = null;

            const callWithReplyFallback = async (fn) => {
                if (origTelegramMessageId) {
                    try {
                        return await fn(replyOpts);
                    } catch (err) {
                        if (err?.error_code === 400 && String(err?.description || '').toLowerCase().includes('reply')) {
                            return await fn({});
                        }
                        throw err;
                    }
                }
                return await fn({});
            };

            try {
                if (!hasFile) {
                    sent = await callWithReplyFallback((opts) => tgApi.sendMessage(telegramId, outgoingText, opts));
                } else {
                    const captionForMedia = outgoingText.length <= 1024 ? outgoingText : '📩 Ответ администрации школы:';
                    const needSeparateText = outgoingText.length > 1024;

                    const sendAsDocument = async (opts) => {
                        const docSent = await tgApi.sendDocument(
                            telegramId,
                            new InputFile(parsedFile.buffer, parsedFile.filename),
                            { caption: captionForMedia, ...opts }
                        );
                        savedMessageType = 'document';
                        savedFileId = docSent?.document?.file_id
                            || docSent?.animation?.file_id
                            || docSent?.video?.file_id
                            || docSent?.audio?.file_id
                            || null;
                        savedFileName = docSent?.document?.file_name || parsedFile.filename;
                        savedMimeType = docSent?.document?.mime_type || parsedFile.mime;
                        return docSent;
                    };

                    if (parsedFile.asPhoto) {
                        try {
                            sent = await callWithReplyFallback((opts) =>
                                tgApi.sendPhoto(
                                    telegramId,
                                    new InputFile(parsedFile.buffer, parsedFile.filename),
                                    { caption: captionForMedia, ...opts }
                                )
                            );
                            savedMessageType = 'photo';
                            if (Array.isArray(sent?.photo) && sent.photo.length > 0) {
                                savedFileId = sent.photo[sent.photo.length - 1].file_id;
                            }
                            savedFileName = parsedFile.filename;
                            savedMimeType = parsedFile.mime;
                        } catch (photoErr) {
                            const desc = String(photoErr?.description || '').toLowerCase();
                            if (photoErr?.error_code === 400 && desc.includes('photo')) {
                                // Если Telegram отверг размеры/пропорции как фото — отправляем как документ
                                sent = await callWithReplyFallback(sendAsDocument);
                            } else {
                                throw photoErr;
                            }
                        }
                    } else {
                        sent = await callWithReplyFallback(sendAsDocument);
                    }

                    if (needSeparateText) {
                        await tgApi.sendMessage(telegramId, outgoingText);
                    }
                }
            } catch (tgErr) {
                const classified = classifyTelegramError(tgErr);
                if (classified) {
                    await updateBotStatusSingle(sql, telegramId, classified).catch(() => {});
                    const reasonMap = {
                        blocked: 'Родитель заблокировал бота — сообщение не доставлено.',
                        deactivated: 'Аккаунт родителя в Telegram удалён.',
                        not_started: 'Родитель ещё не запускал бота.'
                    };
                    return res.status(400).json({
                        status: 'error',
                        message: reasonMap[classified] || 'Не удалось доставить сообщение родителю.'
                    });
                }
                console.error('Ошибка отправки ответа родителю:', tgErr);
                return res.status(502).json({ status: 'error', message: 'Ошибка Telegram API при отправке ответа' });
            }

            await updateBotStatusSingle(sql, telegramId, 'active').catch(() => {});

            const inserted = await sql`
                INSERT INTO parent_messages (
                    telegram_id,
                    direction,
                    history_id,
                    reply_to_message_id,
                    sender_admin_id,
                    message_type,
                    message_text,
                    file_id,
                    file_name,
                    mime_type,
                    telegram_message_id,
                    is_read,
                    created_at
                )
                VALUES (
                    ${telegramId},
                    'out',
                    ${historyId},
                    ${validReplyToId},
                    ${auth.userId},
                    ${savedMessageType},
                    ${text},
                    ${savedFileId},
                    ${savedFileName},
                    ${savedMimeType},
                    ${sent?.message_id || null},
                    TRUE,
                    NOW()
                )
                RETURNING id, created_at
            `;

            await sql`
                UPDATE parent_messages
                SET is_read = TRUE
                WHERE telegram_id = ${telegramId} AND direction = 'in' AND is_read = FALSE
            `;

            const unreadRows = await sql`
                SELECT COUNT(*)::int AS cnt FROM parent_messages WHERE direction = 'in' AND is_read = FALSE
            `;

            return res.status(200).json({
                status: 'success',
                reply: {
                    id: inserted[0].id,
                    text,
                    created_at: inserted[0].created_at,
                    time: formatDateTime(inserted[0].created_at)
                },
                unread_count: Number(unreadRows[0]?.cnt || 0)
            });
        }

        return res.status(400).json({ status: 'error', message: 'Неизвестное действие' });
    } catch (error) {
        console.error('Ошибка обработки POST /api/history:', error);
        return res.status(500).json({ status: 'error', message: 'Ошибка сервера' });
    }
}

async function handleConsentsGet(req, res, auth) {
    if (auth.role !== 'admin') {
        return res.status(403).json({ error: 'Доступ к формам согласия только для администраторов' });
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
                tg_full_name,
                ip_address,
                created_at,
                updated_at
            FROM consent_forms
            WHERE form_key = ${CONSENT_FORM_KEY}
            ORDER BY updated_at DESC, id DESC
        `;

        const classSet = new Set();
        const items = rows.map(r => {
            const cls = (r.school_class || '').trim();
            if (cls) classSet.add(cls);
            const createdMs = new Date(r.created_at).getTime();
            const updatedMs = new Date(r.updated_at).getTime();
            const pickupList = parsePickupPersonsFromRow(r);
            return {
                id: r.id,
                telegram_id: String(r.telegram_id),
                parent_full_name: r.parent_full_name || '',
                phone: r.phone || '',
                child_full_name: r.child_full_name || '',
                school_class: cls,
                restrictions: r.restrictions || '',
                pickup_persons: r.pickup_persons || formatPickupPersonsText(pickupList),
                pickup_persons_list: pickupList,
                consent_confirmed: Boolean(r.consent_confirmed),
                consent_confirmed_at: r.consent_confirmed_at || null,
                consent_confirmed_at_formatted: formatDateTimeExact(r.consent_confirmed_at || r.updated_at),
                consent_text_version: r.consent_text_version || '',
                tg_username: r.tg_username || '',
                tg_full_name: r.tg_full_name || '',
                ip_address: r.ip_address || '',
                created_at: r.created_at,
                updated_at: r.updated_at,
                created_at_formatted: formatDateTime(r.created_at),
                updated_at_formatted: formatDateTime(r.updated_at),
                is_updated: Number.isFinite(createdMs) && Number.isFinite(updatedMs) && updatedMs - createdMs > 1500
            };
        });

        const sortedClasses = [...classSet].sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));

        return res.status(200).json({
            form: {
                key: CONSENT_FORM_KEY,
                title: CONSENT_FORM_TITLE,
                subtitle: CONSENT_FORM_SUBTITLE
            },
            items,
            total: items.length,
            classes: sortedClasses
        });
    } catch (error) {
        console.error('Ошибка загрузки списка согласий:', error);
        return res.status(500).json({ error: 'Ошибка загрузки списка согласий' });
    }
}

export default async function handler(req, res) {
    if (req.method === 'GET' && req.query?.view === 'file') {
        return handleFileProxy(req, res);
    }

    const auth = authenticateRequest(req);
    if (!auth.authenticated) return res.status(401).json({ error: 'Требуется авторизация через Telegram' });
    if (auth.role === 'none') return res.status(403).json({ error: 'Нет доступа' });

    if (req.method === 'POST') {
        return handleInboxPost(req, res, auth);
    }

    if (req.method !== 'GET') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    if (req.query?.view === 'inbox') {
        return handleInboxGet(req, res, auth);
    }

    if (req.query?.view === 'consents') {
        return handleConsentsGet(req, res, auth);
    }

    try {
        await ensureMessageTables(sql);
        await ensureConsentTables(sql);
        const isAdmin = auth.role === 'admin';

        // 1. Получаем саму историю
        const history = await sql`
            SELECT 
                m.id, 
                m.sender_id, 
                m.recipient_id, 
                m.message_text,
                m.photo_file_id,
                m.request_reply,
                m.attach_consent_form,
                m.timestamp,
                (SELECT COUNT(id) FROM acknowledgments a WHERE a.history_id = m.id) as ack_count,
                (SELECT COUNT(id) FROM parent_messages pm WHERE pm.history_id = m.id AND pm.direction = 'in') as replies_count
            FROM history m
            ORDER BY m.timestamp DESC
            LIMIT 50
        `;

        // 2. Получаем всех родителей, чтобы сопоставить их ID с именами
        const parents = await sql`SELECT telegram_id, parent_full_name, child_full_name, school_class FROM parents`;
        const parentMap = new Map();
        parents.forEach(p => parentMap.set(String(p.telegram_id), p));

        // 3. Получаем имена классных руководителей (и других отправителей) из Telegram API
        const senderIdsToResolve = [
            ...new Set(
                history
                    .map(msg => Number(msg.sender_id))
                    .filter(id => id && !ADMIN_IDS.includes(id) && !DEPUTY_IDS.includes(id))
            )
        ];
        const tgNameMap = new Map();
        await Promise.all(
            senderIdsToResolve.map(async (id) => {
                const name = await getTelegramName(id);
                if (name) tgNameMap.set(id, name);
            })
        );

        const formattedHistory = history.map(msg => {
            const timeStr = formatDateTime(msg.timestamp);
            let targetDisplay = msg.recipient_id;

            if (targetDisplay === 'all') targetDisplay = 'Всем родителям';
            else if (targetDisplay === 'sick') targetDisplay = 'Всем болеющим';
            else if (targetDisplay === 'excused') targetDisplay = 'Отсутствующим (уваж.)';
            else if (targetDisplay === 'unexcused') targetDisplay = 'Отсутствующим (неуваж.)';
            else if (targetDisplay === 'late') targetDisplay = 'Опоздавшим';
            else if (!isNaN(targetDisplay)) {
                const p = parentMap.get(String(targetDisplay));
                if (p) {
                    targetDisplay = `${p.parent_full_name} (реб. ${p.child_full_name}, ${p.school_class})`;
                } else {
                    targetDisplay = `Удаленный профиль (ID: ${targetDisplay})`;
                }
            } else {
                targetDisplay = `Класс ${targetDisplay}`;
            }

            let senderDisplay = 'Неизвестно';
            const senderId = Number(msg.sender_id);
            if (ADMIN_IDS.includes(senderId)) {
                senderDisplay = 'Админ';
            } else if (DEPUTY_IDS.includes(senderId)) {
                senderDisplay = 'Замдир.';
            } else if (TEACHERS[senderId]) {
                const teacherClass = TEACHERS[senderId];
                const tgName = tgNameMap.get(senderId);
                senderDisplay = tgName ? `${tgName} — ${teacherClass}` : `Кл. рук. — ${teacherClass}`;
            } else if (senderId) {
                const tgName = tgNameMap.get(senderId);
                senderDisplay = tgName || `Учитель (ID: ${senderId})`;
            }

            const item = {
                id: msg.id,
                sender: senderDisplay,
                target: targetDisplay,
                text: msg.message_text,
                has_photo: Boolean(msg.photo_file_id),
                time: timeStr,
                ack_count: Number(msg.ack_count)
            };
            if (isAdmin) {
                item.request_reply = Boolean(msg.request_reply);
                item.attach_consent_form = Boolean(msg.attach_consent_form);
                item.replies_count = Number(msg.replies_count || 0);
            }
            return item;
        });

        return res.status(200).json({ history: formattedHistory });
    } catch (error) {
        console.error('Ошибка загрузки истории:', error);
        return res.status(500).json({ error: 'Ошибка БД' });
    }
}
