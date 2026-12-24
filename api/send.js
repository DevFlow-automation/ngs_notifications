import { neon } from '@neondatabase/serverless';
import { Bot, InputFile } from 'grammy';
import { authenticateRequest } from '../lib/auth.js';
import {
    classifyTelegramError,
    ensureBotStatusColumns,
    updateBotStatusesBatch
} from '../lib/botStatus.js';
import { ensureMessageTables } from '../lib/messages.js';
import { ensureConsentTables, getConsentWebAppUrl } from '../lib/consent.js';

const sql = neon(process.env.DATABASE_URL);
const bot = new Bot(process.env.BOT_TOKEN);

const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Map([
    ['image/jpeg', 'jpg'],
    ['image/jpg', 'jpg'],
    ['image/png', 'png'],
    ['image/webp', 'webp'],
    ['image/gif', 'gif']
]);

function hasValidImageMagic(buf) {
    if (!buf || buf.length < 12) return false;
    // JPEG
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
    // PNG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    // GIF
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
    // WEBP (RIFF....WEBP)
    if (
        buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
        buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) return true;
    return false;
}

function parseImagePayload(rawDataUrl, rawName) {
    if (!rawDataUrl) return null;
    const str = String(rawDataUrl).trim();
    if (!str) return null;

    const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(str);
    if (!match) {
        return { error: 'Некорректный формат изображения (ожидается JPG, PNG, WebP или GIF)' };
    }

    const mime = match[1].toLowerCase();
    const ext = ALLOWED_IMAGE_MIMES.get(mime);
    if (!ext) {
        return { error: 'Поддерживаются только изображения JPG, PNG, WebP и GIF' };
    }

    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (buffer.length === 0) {
        return { error: 'Изображение пустое' };
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
        return { error: 'Изображение слишком большое (максимум 3.5 МБ после сжатия)' };
    }
    if (!hasValidImageMagic(buffer)) {
        return { error: 'Файл не является корректным изображением' };
    }

    const safeBase = String(rawName || `post.${ext}`)
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 80);
    const filename = safeBase.includes('.') ? safeBase : `${safeBase}.${ext}`;

    return { buffer, filename, mime };
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ status: 'error', message: 'Method Not Allowed' });
    }

    const auth = authenticateRequest(req);
    if (!auth.authenticated) {
        return res.status(401).json({ status: 'error', message: 'Требуется авторизация через Telegram' });
    }
    if (auth.role === 'none') {
        return res.status(403).json({ status: 'error', message: 'Нет доступа к рассылкам' });
    }

    const { target_type, target_value } = req.body || {};
    const text = String(req.body?.text || '').trim();
    const rawImage = req.body?.image_base64;
    const rawImageName = req.body?.image_name;
    const requestReply = auth.role === 'admin' && Boolean(req.body?.request_reply);
    const attachConsentForm = auth.role === 'admin' && Boolean(req.body?.attach_consent_form);
    const consentUrl = attachConsentForm ? getConsentWebAppUrl() : '';
    const statusTargets = ['sick', 'excused', 'unexcused', 'late'];

    if (attachConsentForm && !consentUrl) {
        return res.status(400).json({ status: 'error', message: 'Переменная WEBAPP_URL не настроена на сервере' });
    }

    if (rawImage && auth.role !== 'admin') {
        return res.status(403).json({ status: 'error', message: 'Рассылка изображений доступна только администратору' });
    }

    const parsedImage = parseImagePayload(rawImage, rawImageName);
    if (parsedImage?.error) {
        return res.status(400).json({ status: 'error', message: parsedImage.error });
    }
    const hasImage = Boolean(parsedImage);

    if (!hasImage && (!text || text.length > 4096)) {
        return res.status(400).json({ status: 'error', message: 'Текст сообщения должен быть от 1 до 4096 символов' });
    }
    if (hasImage && text.length > 4096) {
        return res.status(400).json({ status: 'error', message: 'Текст поста не должен превышать 4096 символов' });
    }

    // Ограничения прав для классного руководителя
    if (auth.role === 'teacher') {
        if (target_type !== 'class' && target_type !== 'student') {
            return res.status(403).json({ status: 'error', message: 'Учитель может отправлять сообщения только своему классу или ученику своего класса' });
        }
        if (target_type === 'class' && String(target_value || '').trim() !== auth.teacherClass) {
            return res.status(403).json({ status: 'error', message: 'Запрещена рассылка в чужой класс' });
        }
    }

    try {
        let parentIds = [];
        let recipientRecordValue = String(target_value || '');

        // Логика выборки получателей из базы
        if (target_type === 'all') {
            const rows = await sql`SELECT DISTINCT telegram_id FROM parents`;
            parentIds = rows.map(r => r.telegram_id);
            recipientRecordValue = 'all';
        } else if (statusTargets.includes(target_type)) {
            const rows = await sql`SELECT DISTINCT telegram_id FROM parents WHERE student_status = ${target_type}`;
            parentIds = rows.map(r => r.telegram_id);
            recipientRecordValue = target_type;
        } else if (target_type === 'class') {
            const targetClass = String(target_value || '').trim();
            if (!targetClass) return res.status(400).json({ status: 'error', message: 'Не указан класс' });
            const rows = await sql`SELECT DISTINCT telegram_id FROM parents WHERE school_class = ${targetClass}`;
            parentIds = rows.map(r => r.telegram_id);
            recipientRecordValue = targetClass;
        } else if (target_type === 'student') {
            const targetTgId = String(target_value || '').trim();
            if (!/^\d{5,15}$/.test(targetTgId)) {
                return res.status(400).json({ status: 'error', message: 'Некорректный получатель' });
            }
            if (auth.role === 'teacher') {
                const check = await sql`
                    SELECT 1 FROM parents
                    WHERE telegram_id = ${targetTgId} AND school_class = ${auth.teacherClass}
                    LIMIT 1
                `;
                if (check.length === 0) {
                    return res.status(403).json({ status: 'error', message: 'Этот родитель не относится к вашему классу' });
                }
            }
            parentIds = [targetTgId];
            recipientRecordValue = targetTgId;
        } else {
            return res.status(400).json({ status: 'error', message: 'Неверный тип рассылки' });
        }

        if (parentIds.length === 0) {
            return res.status(400).json({ status: 'error', message: 'Нет получателей в этой категории' });
        }

        // 1. Создаем запись в истории сообщений (sender_id берется строго из проверенного Telegram initData)
        await ensureMessageTables(sql);
        await ensureConsentTables(sql);
        const msgResult = await sql`
            INSERT INTO history (sender_id, recipient_id, message_text, request_reply, attach_consent_form, timestamp)
            VALUES (${auth.userId}, ${recipientRecordValue}, ${text}, ${requestReply}, ${attachConsentForm}, NOW())
            RETURNING id
        `;
        const newMsgId = msgResult[0].id;

        let successCount = 0;
        let failedCount = 0;
        let cachedFileId = null;
        const unreachableIds = [];
        const statusByTgId = new Map();
        const actionRow = [{ text: "Ознакомлен ✅", callback_data: `ack_${newMsgId}` }];
        if (requestReply) {
            actionRow.push({ text: "💬 Ответить", callback_data: `reply_${newMsgId}` });
        }
        const inlineKeyboard = [actionRow];
        if (attachConsentForm) {
            inlineKeyboard.push([{ text: "📋 Заполнить согласие", web_app: { url: consentUrl } }]);
        }
        const replyMarkup = {
            inline_keyboard: inlineKeyboard
        };

        const deliverSingle = async (pid) => {
            if (!hasImage) {
                await bot.api.sendMessage(pid, text, { reply_markup: replyMarkup });
                return null;
            }

            const photoInput = cachedFileId || new InputFile(parsedImage.buffer, parsedImage.filename);
            let sent;
            if (text.length <= 1024) {
                const opts = { reply_markup: replyMarkup };
                if (text) opts.caption = text;
                sent = await bot.api.sendPhoto(pid, photoInput, opts);
            } else {
                // Если текст длиннее лимита подписи Telegram (1024), отправляем фото и сразу следом текст с кнопками
                sent = await bot.api.sendPhoto(pid, photoInput);
                await bot.api.sendMessage(pid, text, { reply_markup: replyMarkup });
            }

            if (Array.isArray(sent?.photo) && sent.photo.length > 0) {
                return sent.photo[sent.photo.length - 1].file_id;
            }
            return null;
        };

        const sendToParent = async (pid) => {
            try {
                const fileId = await deliverSingle(pid);
                return { ok: true, pid, fileId };
            } catch (err) {
                const retryAfter = err?.parameters?.retry_after;
                if (err?.error_code === 429 && retryAfter) {
                    await new Promise(resolve => setTimeout(resolve, (retryAfter + 0.5) * 1000));
                    try {
                        const fileId = await deliverSingle(pid);
                        return { ok: true, pid, fileId };
                    } catch (retryErr) {
                        return { ok: false, pid, err: retryErr };
                    }
                }
                return { ok: false, pid, err };
            }
        };

        const recordResult = (r) => {
            if (r.ok) {
                successCount++;
                statusByTgId.set(String(r.pid), 'active');
                if (r.fileId && !cachedFileId) {
                    cachedFileId = r.fileId;
                }
            } else {
                failedCount++;
                const classified = classifyTelegramError(r.err);
                if (classified) {
                    statusByTgId.set(String(r.pid), classified);
                    unreachableIds.push(`${r.pid} (${classified})`);
                } else {
                    console.error(`Ошибка отправки пользователю ${r.pid}:`, r.err?.message || r.err);
                }
            }
        };

        // 2. Если есть фото — сначала получаем Telegram file_id на первом доступном получателе,
        //    чтобы остальным 100+ родителям отправлять мгновенно по file_id без повторной загрузки байтов
        let startIndex = 0;
        if (hasImage) {
            while (startIndex < parentIds.length && !cachedFileId) {
                const resOne = await sendToParent(parentIds[startIndex]);
                recordResult(resOne);
                startIndex++;
            }
        }

        // 3. Делаем рассылку оставшимся получателям пачками (до 25 сообщений/сек)
        const BATCH_SIZE = 25;
        const BATCH_INTERVAL_MS = 1000;

        for (let i = startIndex; i < parentIds.length; i += BATCH_SIZE) {
            const batchStart = Date.now();
            const batch = parentIds.slice(i, i + BATCH_SIZE);
            const results = await Promise.all(batch.map(sendToParent));
            results.forEach(recordResult);

            if (i + BATCH_SIZE < parentIds.length) {
                const waitMs = Math.max(0, BATCH_INTERVAL_MS - (Date.now() - batchStart));
                if (waitMs > 0) {
                    await new Promise(resolve => setTimeout(resolve, waitMs));
                }
            }
        }

        // Сохраняем полученный file_id фото в историю рассылок
        if (cachedFileId) {
            await sql`
                UPDATE history
                SET photo_file_id = ${cachedFileId}
                WHERE id = ${newMsgId}
            `.catch(err => console.error('Ошибка сохранения photo_file_id в history:', err));
        }

        try {
            await ensureBotStatusColumns(sql);
            await updateBotStatusesBatch(sql, statusByTgId);
        } catch (statusErr) {
            console.error('Ошибка обновления bot_status после рассылки:', statusErr);
        }

        if (unreachableIds.length > 0) {
            console.warn(`Недоставлено (бот заблокирован/удалён/чат не найден, ${unreachableIds.length} шт.): ${unreachableIds.join(', ')}`);
        }

        const resp = { status: 'success', count: successCount, has_photo: hasImage, attach_consent_form: attachConsentForm };
        if (auth.role === 'admin') {
            resp.failed = failedCount;
        }
        return res.status(200).json(resp);
    } catch (error) {
        console.error('Ошибка при рассылке:', error);
        return res.status(500).json({ status: 'error', message: 'Ошибка БД при рассылке.' });
    }
}
