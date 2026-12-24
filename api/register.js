import { neon } from '@neondatabase/serverless';
import { Bot } from 'grammy';
import { authenticateRequest, VALID_CLASSES } from '../lib/auth.js';
import {
    classifyTelegramError,
    ensureBotStatusColumns,
    updateBotStatusSingle
} from '../lib/botStatus.js';
import { buildParentProfilesMap, formatDateTime } from '../lib/messages.js';
import {
    CONSENT_AGREEMENT_TEXT,
    CONSENT_FORM_KEY,
    CONSENT_FORM_SUBTITLE,
    CONSENT_FORM_TITLE,
    CONSENT_TEXT_VERSION,
    ensureConsentTables,
    extractClientIp,
    formatDateTimeExact,
    formatPickupPersonsText,
    normalizePickupPersonsList,
    parsePickupPersonsFromRow
} from '../lib/consent.js';

const sql = neon(process.env.DATABASE_URL);
const bot = new Bot(process.env.BOT_TOKEN);

async function handleConsentGet(req, res) {
    const auth = authenticateRequest(req);
    if (!auth.authenticated || !auth.userId) {
        return res.status(401).json({ status: 'error', message: 'Откройте форму через Telegram-бот' });
    }

    const userId = auth.userId;

    try {
        await ensureConsentTables(sql);

        const [existingRows, parentRows] = await Promise.all([
            sql`
                SELECT
                    id,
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
                    created_at,
                    updated_at
                FROM consent_forms
                WHERE form_key = ${CONSENT_FORM_KEY} AND telegram_id = ${userId}
                LIMIT 1
            `,
            sql`
                SELECT telegram_id, parent_full_name, child_full_name, school_class, phone, email, student_status
                FROM parents
                WHERE telegram_id = ${userId}
                ORDER BY school_class, child_full_name
            `
        ]);

        const profileMap = buildParentProfilesMap(parentRows);
        const profile = profileMap.get(String(userId)) || null;
        const row = existingRows[0] || null;

        return res.status(200).json({
            status: 'success',
            form: {
                key: CONSENT_FORM_KEY,
                title: CONSENT_FORM_TITLE,
                subtitle: CONSENT_FORM_SUBTITLE,
                agreement_text: CONSENT_AGREEMENT_TEXT,
                version: CONSENT_TEXT_VERSION
            },
            existing: row
                ? {
                    id: row.id,
                    parent_full_name: row.parent_full_name || '',
                    phone: row.phone || '',
                    child_full_name: row.child_full_name || '',
                    school_class: row.school_class || '',
                    restrictions: row.restrictions || '',
                    pickup_persons: row.pickup_persons || '',
                    pickup_persons_list: parsePickupPersonsFromRow(row),
                    consent_confirmed: Boolean(row.consent_confirmed),
                    consent_confirmed_at: row.consent_confirmed_at || row.updated_at,
                    consent_confirmed_at_formatted: formatDateTimeExact(row.consent_confirmed_at || row.updated_at),
                    created_at: row.created_at,
                    updated_at: row.updated_at,
                    created_at_formatted: formatDateTime(row.created_at),
                    updated_at_formatted: formatDateTime(row.updated_at)
                }
                : null,
            profile: profile
                ? {
                    parent_full_name: profile.parent_full_name || '',
                    phone: profile.phone || '',
                    children: profile.children.map(c => ({
                        child_full_name: c.child_full_name,
                        school_class: c.school_class
                    }))
                }
                : null
        });
    } catch (error) {
        console.error('Ошибка загрузки формы согласия:', error);
        return res.status(500).json({ status: 'error', message: 'Ошибка загрузки данных формы.' });
    }
}

async function handleConsentPost(req, res) {
    const auth = authenticateRequest(req);
    if (!auth.authenticated || !auth.userId) {
        return res.status(401).json({ status: 'error', message: 'Откройте форму через Telegram-бот' });
    }

    const userId = auth.userId;
    const parentName = String(req.body?.parent_full_name || '').trim().slice(0, 200);
    const phone = String(req.body?.phone || '').trim().slice(0, 60);
    const childName = String(req.body?.child_full_name || '').trim().slice(0, 200);
    const schoolClass = String(req.body?.school_class || '').trim().toUpperCase();
    const restrictions = String(req.body?.restrictions || '').trim().slice(0, 2000);
    const consentConfirmed = Boolean(req.body?.consent_confirmed);

    let pickupList = [];
    if (Array.isArray(req.body?.pickup_persons_list)) {
        const normalized = normalizePickupPersonsList(req.body.pickup_persons_list);
        if (normalized.error) {
            return res.status(400).json({ status: 'error', message: normalized.error });
        }
        pickupList = normalized.list;
    } else if (typeof req.body?.pickup_persons === 'string' && req.body.pickup_persons.trim()) {
        pickupList = parsePickupPersonsFromRow({ pickup_persons: req.body.pickup_persons });
    }
    const pickupPersonsText = formatPickupPersonsText(pickupList).slice(0, 2000);
    const pickupPersonsJsonStr = JSON.stringify(pickupList);

    if (!parentName) {
        return res.status(400).json({ status: 'error', message: 'Укажите ФИО родителя' });
    }
    if (!phone) {
        return res.status(400).json({ status: 'error', message: 'Укажите контактный телефон' });
    }
    if (!childName) {
        return res.status(400).json({ status: 'error', message: 'Укажите ФИО ученика' });
    }
    if (!VALID_CLASSES.has(schoolClass)) {
        return res.status(400).json({ status: 'error', message: 'Выберите корректный класс из списка' });
    }
    if (!consentConfirmed) {
        return res.status(400).json({
            status: 'error',
            message: 'Необходимо отметить согласие на участие ребёнка в программе «Зимняя школа» и достоверность данных'
        });
    }

    const tgUsername = String(auth.tgUser?.username || '').trim().slice(0, 100);
    const tgFullName = [auth.tgUser?.first_name, auth.tgUser?.last_name].filter(Boolean).join(' ').trim().slice(0, 200);
    const ipAddress = extractClientIp(req);

    try {
        await ensureConsentTables(sql);

        const prev = await sql`
            SELECT id FROM consent_forms
            WHERE form_key = ${CONSENT_FORM_KEY} AND telegram_id = ${userId}
            LIMIT 1
        `;
        const isUpdate = prev.length > 0;

        const savedRows = await sql`
            INSERT INTO consent_forms (
                form_key,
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
            )
            VALUES (
                ${CONSENT_FORM_KEY},
                ${userId},
                ${parentName},
                ${phone},
                ${childName},
                ${schoolClass},
                ${restrictions},
                ${pickupPersonsText},
                ${pickupPersonsJsonStr}::jsonb,
                TRUE,
                NOW(),
                ${CONSENT_TEXT_VERSION},
                ${tgUsername},
                ${tgFullName},
                ${ipAddress},
                NOW(),
                NOW()
            )
            ON CONFLICT (form_key, telegram_id)
            DO UPDATE SET
                parent_full_name = EXCLUDED.parent_full_name,
                phone = EXCLUDED.phone,
                child_full_name = EXCLUDED.child_full_name,
                school_class = EXCLUDED.school_class,
                restrictions = EXCLUDED.restrictions,
                pickup_persons = EXCLUDED.pickup_persons,
                pickup_persons_json = EXCLUDED.pickup_persons_json,
                consent_confirmed = TRUE,
                consent_confirmed_at = NOW(),
                consent_text_version = EXCLUDED.consent_text_version,
                tg_username = EXCLUDED.tg_username,
                tg_full_name = EXCLUDED.tg_full_name,
                ip_address = EXCLUDED.ip_address,
                updated_at = NOW()
            RETURNING id, created_at, updated_at, consent_confirmed_at
        `;

        const saved = savedRows[0];
        const confirmedExact = formatDateTimeExact(saved.consent_confirmed_at || saved.updated_at);

        try {
            const actionWord = isUpdate ? 'обновлено и подтверждено' : 'принято и подтверждено';
            const pickupDisplay = pickupList.length > 0
                ? '\n' + pickupList.map((p, idx) => `   ${idx + 1}. ${p.full_name} (${p.phone})`).join('\n')
                : ' Не указаны';
            const lines = [
                `✅ ${CONSENT_FORM_TITLE} №${saved.id}`,
                `📅 Программа «Зимняя школа» (${CONSENT_FORM_SUBTITLE}) — ${actionWord}`,
                '',
                `👤 Родитель: ${parentName}`,
                `📞 Телефон: ${phone}`,
                `🎓 Ученик: ${childName} (${schoolClass})`,
                `⚠️ Ограничения: ${restrictions || 'Не указаны'}`,
                `🤝 Разрешено передавать:${pickupDisplay}`,
                '',
                `🖊 Электронное подтверждение: Telegram ID ${userId}${tgUsername ? ` (@${tgUsername})` : ''}, ${confirmedExact}`,
                'Родитель подтвердил достоверность данных и согласие на участие ребёнка в программе «Зимняя школа».',
                '',
                'При необходимости вы можете открыть форму повторно и перезаписать данные.'
            ];
            await bot.api.sendMessage(userId, lines.join('\n'));
            await updateBotStatusSingle(sql, userId, 'active').catch(() => {});
        } catch (botError) {
            console.error(`Не удалось отправить подтверждение согласия ${userId}:`, botError);
        }

        return res.status(200).json({
            status: 'success',
            updated: isUpdate,
            id: saved.id,
            updated_at: saved.updated_at,
            updated_at_formatted: formatDateTime(saved.updated_at),
            confirmed_at_formatted: confirmedExact
        });
    } catch (error) {
        console.error('Ошибка сохранения формы согласия:', error);
        return res.status(500).json({ status: 'error', message: 'Ошибка БД. Попробуйте ещё раз.' });
    }
}

export default async function handler(req, res) {
    const mode = String(req.query?.mode || req.body?.mode || '').trim();

    if (mode === 'consent') {
        if (req.method === 'GET') return handleConsentGet(req, res);
        if (req.method === 'POST') return handleConsentPost(req, res);
        return res.status(405).json({ status: 'error', message: 'Method Not Allowed' });
    }

    if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Method Not Allowed' });

    const auth = authenticateRequest(req);
    if (!auth.authenticated || !auth.userId) {
        return res.status(401).json({ status: 'error', message: 'Откройте анкету через Telegram-бот' });
    }

    const userId = auth.userId;
    const parentName = String(req.body?.parent_full_name || '').trim().slice(0, 200);
    const childName = String(req.body?.child_full_name || '').trim().slice(0, 200);
    const schoolClass = String(req.body?.school_class || '').trim().toUpperCase();
    const phone = String(req.body?.phone || '').trim().slice(0, 50);
    const email = String(req.body?.email || 'Не указан').trim().slice(0, 200) || 'Не указан';
    const address = String(req.body?.address || 'Не указан').trim().slice(0, 300) || 'Не указан';

    if (!parentName || !childName || !phone || !VALID_CLASSES.has(schoolClass)) {
        return res.status(400).json({ status: 'error', message: 'Заполните корректно ФИО, телефон и класс' });
    }

    try {
        // Проверяем, не зарегистрирован ли уже этот пользователь
        const existing = await sql`SELECT id FROM parents WHERE telegram_id = ${userId} LIMIT 1`;

        if (existing.length > 0) {
            return res.status(400).json({ status: 'error', message: 'Вы уже зарегистрированы!' });
        }

        await ensureBotStatusColumns(sql);

        // Сохраняем в базу (student_status по умолчанию 'present')
        await sql`
            INSERT INTO parents (telegram_id, parent_full_name, child_full_name, school_class, phone, email, address, student_status, bot_status, bot_status_updated_at)
            VALUES (${userId}, ${parentName}, ${childName}, ${schoolClass}, ${phone}, ${email}, ${address}, 'present', 'unknown', NOW())
        `;

        // Отправляем уведомление в бот и фиксируем статус доступности
        try {
            await bot.api.sendMessage(userId, "Регистрация успешно завершена! Теперь вы будете получать оповещения.");
            await updateBotStatusSingle(sql, userId, 'active').catch(() => {});
        } catch (botError) {
            console.error(`Не удалось отправить сообщение ${userId}:`, botError);
            const classified = classifyTelegramError(botError) || 'not_started';
            await updateBotStatusSingle(sql, userId, classified).catch(() => {});
        }

        return res.status(200).json({ status: 'success' });
    } catch (error) {
        console.error('Ошибка при регистрации:', error);
        return res.status(500).json({ status: 'error', message: 'Ошибка БД. Попробуйте еще раз.' });
    }
}
