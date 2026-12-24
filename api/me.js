import { neon } from '@neondatabase/serverless';
import { authenticateRequest, createExportToken } from '../lib/auth.js';
import { ensureMessageTables } from '../lib/messages.js';
import { CONSENT_FORM_KEY, ensureConsentTables } from '../lib/consent.js';

const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;

export default async function handler(req, res) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });

    const auth = authenticateRequest(req);
    if (!auth.authenticated || auth.role === 'none') {
        return res.status(200).json({ role: 'none', class: null });
    }

    const response = {
        role: auth.role,
        class: auth.teacherClass
    };

    if (auth.role === 'admin' || auth.role === 'deputy') {
        response.export_token = createExportToken(auth.userId);
    }

    if (auth.role === 'admin' && sql) {
        try {
            await ensureMessageTables(sql);
            await ensureConsentTables(sql);
            const [rows, consentRows] = await Promise.all([
                sql`
                    SELECT COUNT(*)::int AS cnt
                    FROM parent_messages
                    WHERE direction = 'in' AND is_read = FALSE
                `,
                sql`
                    SELECT COUNT(*)::int AS cnt
                    FROM consent_forms
                    WHERE form_key = ${CONSENT_FORM_KEY}
                `
            ]);
            response.unread_messages = Number(rows[0]?.cnt || 0);
            response.consents_count = Number(consentRows[0]?.cnt || 0);
        } catch (err) {
            console.error('Ошибка подсчёта счётчиков в /api/me:', err);
            response.unread_messages = 0;
            response.consents_count = 0;
        }
    }

    return res.status(200).json(response);
}
