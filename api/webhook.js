import { Bot } from 'grammy';
import { neon } from '@neondatabase/serverless';
import { ADMIN_IDS, DEPUTY_IDS, TEACHERS, verifyWebhookSecret } from '../lib/auth.js';
import { updateBotStatusSingle } from '../lib/botStatus.js';
import { ensureMessageTables, extractIncomingMessagePayload } from '../lib/messages.js';
import { ensureConsentTables, getConsentWebAppUrl } from '../lib/consent.js';

const sql = neon(process.env.DATABASE_URL);
const bot = new Bot(process.env.BOT_TOKEN);

// Глобальный перехватчик ошибок бота (защита от падений)
bot.catch((err) => {
    console.error(`Ошибка обработки у пользователя ${err.ctx.from?.id}:`, err.error);
});

bot.command('start', async (ctx) => {
    const userId = ctx.from.id;
    const isStaff = ADMIN_IDS.includes(userId) || DEPUTY_IDS.includes(userId) || !!TEACHERS[userId];
    const WEBAPP_URL = process.env.WEBAPP_URL;

    if (isStaff) {
        let roleName = "классный руководитель";
        if (ADMIN_IDS.includes(userId)) roleName = "администратор";
        else if (DEPUTY_IDS.includes(userId)) roleName = "замдиректора";

        await ctx.reply(`Добро пожаловать, ${roleName}! Нажмите кнопку ниже, чтобы открыть панель управления.`, {
            reply_markup: {
                inline_keyboard: [[{ text: "Панель управления", web_app: { url: WEBAPP_URL } }]]
            }
        });
        
        return; // КРИТИЧЕСКИ ВАЖНО: Останавливаем код, чтобы не дублировать сообщения
    }

    try {
        const parents = await sql`SELECT * FROM parents WHERE telegram_id = ${userId} LIMIT 1`;
        
        if (parents.length === 0) {
            await ctx.reply(
                "Добро пожаловать в официальный бот оповещений New Generation School.\n\nДля подключения к системе рассылки необходимо заполнить анкету.", 
                {
                    reply_markup: {
                        inline_keyboard: [[{ text: "📝 Пройти регистрацию", web_app: { url: `${WEBAPP_URL}/register.html` } }]]
                    }
                }
            );
        } else {
            await updateBotStatusSingle(sql, userId, 'active').catch(() => {});
            await ctx.reply("Вы уже зарегистрированы в системе оповещений.\n\nЕсли вы хотите добавить данные еще одного ребенка, отправьте команду /add_child");
        }
    } catch (error) {
        console.error("Ошибка БД при /start:", error);
        await ctx.reply("Система временно недоступна. Пожалуйста, попробуйте позже.");
    }
});

// Отслеживаем блокировку / разблокировку бота родителем в реальном времени
bot.on('my_chat_member', async (ctx) => {
    if (ctx.chat?.type !== 'private') return;
    const tgUserId = ctx.from?.id || ctx.chat?.id;
    const newStatus = ctx.myChatMember?.new_chat_member?.status;
    if (!tgUserId || !newStatus) return;

    try {
        if (newStatus === 'kicked') {
            await updateBotStatusSingle(sql, tgUserId, 'blocked');
        } else if (newStatus === 'member') {
            await updateBotStatusSingle(sql, tgUserId, 'active');
        }
    } catch (error) {
        console.error('Ошибка обновления bot_status в my_chat_member:', error);
    }
});

bot.callbackQuery(/^ack_(\d+)$/, async (ctx) => {
    const historyId = parseInt(ctx.match[1], 10);
    const userId = ctx.from.id;

    try {
        await ensureMessageTables(sql);
        await ensureConsentTables(sql);
        const existing = await sql`
            SELECT id FROM acknowledgments 
            WHERE history_id = ${historyId} AND telegram_id = ${userId}
        `;

        if (existing.length === 0) {
            await sql`
                INSERT INTO acknowledgments (history_id, telegram_id, timestamp) 
                VALUES (${historyId}, ${userId}, NOW())
            `;
        }
        await updateBotStatusSingle(sql, userId, 'active').catch(() => {});

        const histRows = await sql`SELECT request_reply, attach_consent_form FROM history WHERE id = ${historyId} LIMIT 1`;
        await ctx.answerCallbackQuery("Вы подтвердили ознакомление!");

        const remainingRows = [];
        if (histRows[0]?.request_reply) {
            remainingRows.push([{ text: "💬 Ответить", callback_data: `reply_${historyId}` }]);
        }
        if (histRows[0]?.attach_consent_form) {
            const consentUrl = getConsentWebAppUrl();
            if (consentUrl) {
                remainingRows.push([{ text: "📋 Заполнить согласие", web_app: { url: consentUrl } }]);
            }
        }

        if (remainingRows.length > 0) {
            await ctx.editMessageReplyMarkup({
                reply_markup: {
                    inline_keyboard: remainingRows
                }
            }).catch(() => {});
        } else {
            await ctx.editMessageReplyMarkup().catch(() => {});
        }
    } catch (error) {
        console.error(error);
        await ctx.answerCallbackQuery({ text: "Произошла ошибка.", show_alert: true });
    }
});

// Нажатие родителем кнопки «💬 Ответить» под конкретной рассылкой
bot.callbackQuery(/^reply_(\d+)$/, async (ctx) => {
    const historyId = parseInt(ctx.match[1], 10);
    const userId = ctx.from.id;

    try {
        await ensureMessageTables(sql);
        await sql`
            INSERT INTO parent_reply_state (telegram_id, history_id, updated_at)
            VALUES (${userId}, ${historyId}, NOW())
            ON CONFLICT (telegram_id)
            DO UPDATE SET history_id = EXCLUDED.history_id, updated_at = NOW()
        `;
        await updateBotStatusSingle(sql, userId, 'active').catch(() => {});

        const histRows = await sql`SELECT message_text, photo_file_id FROM history WHERE id = ${historyId} LIMIT 1`;
        const rawText = histRows[0]?.message_text ? String(histRows[0].message_text).trim() : '';
        const rawSnippet = rawText || (histRows[0]?.photo_file_id ? '[Изображение]' : '');
        const snippet = rawSnippet.length > 140 ? `${rawSnippet.slice(0, 140)}…` : rawSnippet;

        await ctx.answerCallbackQuery("Напишите ваш ответ в чат");
        const promptText = snippet
            ? `✍️ Напишите ваш ответ на рассылку:\n«${snippet}»\n\nМожно отправить текст, фото или документ прямо сюда в чат.`
            : "✍️ Напишите ваш ответ прямо сюда в чат (можно отправить текст, фото или документ).";

        await ctx.reply(promptText, {
            reply_markup: {
                force_reply: true,
                input_field_placeholder: 'Напишите ваш ответ...'
            }
        });
    } catch (error) {
        console.error("Ошибка обработки reply callback:", error);
        await ctx.answerCallbackQuery({ text: "Не удалось открыть ответ, просто напишите сообщение в чат.", show_alert: true });
    }
});

// Приём входящих сообщений от родителей (текст, фото, документы, голосовые и др.)
bot.on('message', async (ctx) => {
    if (ctx.chat?.type !== 'private') return;
    if (!ctx.from || ctx.from.is_bot) return;

    const msg = ctx.message;
    if (typeof msg?.text === 'string' && msg.text.trim().startsWith('/')) {
        return;
    }

    const payload = extractIncomingMessagePayload(msg);
    if (!payload) return;

    const userId = ctx.from.id;
    const senderTgName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ').trim();
    const senderTgUsername = ctx.from.username || '';
    const mediaGroupId = msg.media_group_id ? String(msg.media_group_id) : null;

    try {
        await ensureMessageTables(sql);

        const parentRows = await sql`SELECT id FROM parents WHERE telegram_id = ${userId} LIMIT 1`;
        const isRegisteredParent = parentRows.length > 0;
        const isAdmin = ADMIN_IDS.includes(userId);
        const isTeacherOrDeputy = DEPUTY_IDS.includes(userId) || !!TEACHERS[userId];

        // Если классный руководитель или замдиректора (не родитель) написал текст просто в чат боту —
        // не засоряем «Ответы родителей», а подсказываем открыть WebApp «Панель управления»
        if (isTeacherOrDeputy && !isRegisteredParent) {
            const WEBAPP_URL = process.env.WEBAPP_URL;
            const extra = WEBAPP_URL
                ? {
                    reply_markup: {
                        inline_keyboard: [[{ text: "Панель управления", web_app: { url: WEBAPP_URL } }]]
                    }
                }
                : {};
            await ctx.reply(
                "ℹ️ Сообщения, написанные просто в чат с ботом, родителям не отправляются.\n\nЧтобы сделать рассылку, нажмите кнопку «Панель управления» ниже.",
                extra
            );
            return;
        }

        // Определяем, на какую рассылку отвечает родитель (если применимо)
        let historyId = null;
        const replyTo = msg.reply_to_message;

        if (replyTo?.from?.is_bot) {
            const replyText = typeof replyTo.text === 'string'
                ? replyTo.text
                : (typeof replyTo.caption === 'string' ? replyTo.caption : '');
            if (replyText.startsWith('✍️ Напишите ваш ответ')) {
                const stateRows = await sql`
                    SELECT history_id FROM parent_reply_state
                    WHERE telegram_id = ${userId}
                    LIMIT 1
                `;
                if (stateRows.length > 0) historyId = stateRows[0].history_id;
            } else if (replyText) {
                const matchedHist = await sql`
                    SELECT id FROM history
                    WHERE message_text = ${replyText}
                    ORDER BY id DESC
                    LIMIT 1
                `;
                if (matchedHist.length > 0) historyId = matchedHist[0].id;
            }
        }

        if (!historyId) {
            const recentState = await sql`
                SELECT history_id FROM parent_reply_state
                WHERE telegram_id = ${userId}
                  AND updated_at > NOW() - INTERVAL '2 hours'
                LIMIT 1
            `;
            if (recentState.length > 0) historyId = recentState[0].history_id;
        }

        // Не отправляем по 5 одинаковых подтверждений, если родитель прислал альбом из нескольких фото
        let alreadyConfirmedAlbum = false;
        if (mediaGroupId) {
            const dup = await sql`
                SELECT 1 FROM parent_messages
                WHERE telegram_id = ${userId} AND media_group_id = ${mediaGroupId}
                LIMIT 1
            `;
            alreadyConfirmedAlbum = dup.length > 0;
        }

        await sql`
            INSERT INTO parent_messages (
                telegram_id,
                direction,
                history_id,
                sender_tg_name,
                sender_tg_username,
                message_type,
                message_text,
                file_id,
                file_name,
                mime_type,
                telegram_message_id,
                media_group_id,
                is_read,
                created_at
            )
            VALUES (
                ${userId},
                'in',
                ${historyId},
                ${senderTgName},
                ${senderTgUsername},
                ${payload.message_type},
                ${payload.message_text},
                ${payload.file_id},
                ${payload.file_name},
                ${payload.mime_type},
                ${msg.message_id || null},
                ${mediaGroupId},
                FALSE,
                NOW()
            )
        `;

        if (isRegisteredParent) {
            await updateBotStatusSingle(sql, userId, 'active').catch(() => {});
        }

        if (!alreadyConfirmedAlbum) {
            if (isRegisteredParent) {
                await ctx.reply("✅ Ваше сообщение получено и передано администрации школы.");
            } else if (isAdmin) {
                await ctx.reply("✅ Тестовое сообщение сохранено во вкладке «Ответы» (ваш аккаунт не в базе родителей).");
            } else {
                const WEBAPP_URL = process.env.WEBAPP_URL;
                const extra = WEBAPP_URL
                    ? {
                        reply_markup: {
                            inline_keyboard: [[{ text: "📝 Пройти регистрацию", web_app: { url: `${WEBAPP_URL}/register.html` } }]]
                        }
                    }
                    : {};
                await ctx.reply(
                    "✅ Ваше сообщение получено и передано администрации школы.\n\n⚠️ Ваш аккаунт ещё не зарегистрирован в базе родителей — пожалуйста, пройдите регистрацию, чтобы школа видела ФИО ребёнка и класс.",
                    extra
                );
            }
        }
    } catch (error) {
        console.error("Ошибка сохранения входящего сообщения:", error);
        await ctx.reply("Не удалось принять сообщение из-за временной ошибки. Пожалуйста, попробуйте чуть позже.").catch(() => {});
    }
});

// Пуленепробиваемый обработчик для Vercel Serverless
// ГАРАНТИРУЕТ отправку 200 OK в Telegram, чтобы избежать шторма дублей
// Пуленепробиваемый обработчик для Vercel Serverless
export default async function handler(req, res) {
    if (req.method === 'POST') {
        if (!verifyWebhookSecret(req)) {
            return res.status(403).send('Forbidden');
        }
        try {
            // Явная инициализация бота для бессерверной среды
            await bot.init(); 
            await bot.handleUpdate(req.body);
        } catch (error) {
            console.error("Критическая ошибка вебхука:", error);
        }
    }
    return res.status(200).send('OK');
}
