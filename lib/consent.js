const CONSENT_FORM_KEY = 'winter_dec21_jan17';
const CONSENT_FORM_TITLE = 'Согласие родителей (законных представителей)';
const CONSENT_FORM_SUBTITLE = 'с 21 декабря по 17 января';
const CONSENT_TEXT_VERSION = 'v1_winter_school_21dec_17jan';

const CONSENT_AGREEMENT_TEXT =
    'Отправляя данную форму, я подтверждаю, что являюсь родителем (законным представителем) указанного ученика, ' +
    'все внесённые мной данные достоверны (включая сведения об ограничениях по здоровью и списке лиц, которым разрешено забирать ребёнка), ' +
    'и я даю согласие на участие моего ребёнка в программе «Зимняя школа» (с 21 декабря по 17 января). ' +
    'Я согласен(на) с тем, что подтверждение через мой личный аккаунт Telegram фиксируется в системе школы ' +
    '(Telegram ID, дата и время отправки) и имеет силу письменного согласия.';

let consentSchemaEnsured = false;

async function ensureConsentTables(sql) {
    if (consentSchemaEnsured) return;

    await sql`ALTER TABLE history ADD COLUMN IF NOT EXISTS attach_consent_form BOOLEAN DEFAULT FALSE`;

    await sql`
        CREATE TABLE IF NOT EXISTS consent_forms (
            id SERIAL PRIMARY KEY,
            form_key TEXT NOT NULL DEFAULT 'winter_dec21_jan17',
            telegram_id BIGINT NOT NULL,
            parent_full_name TEXT NOT NULL,
            phone TEXT NOT NULL,
            child_full_name TEXT NOT NULL,
            school_class TEXT NOT NULL,
            restrictions TEXT NOT NULL DEFAULT '',
            pickup_persons TEXT NOT NULL DEFAULT '',
            pickup_persons_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            consent_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
            consent_confirmed_at TIMESTAMPTZ,
            consent_text_version TEXT NOT NULL DEFAULT '',
            tg_username TEXT NOT NULL DEFAULT '',
            tg_full_name TEXT NOT NULL DEFAULT '',
            ip_address TEXT NOT NULL DEFAULT '',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (form_key, telegram_id)
        )
    `;

    // На случай если таблица была создана предыдущей версией схемы
    await sql`ALTER TABLE consent_forms ADD COLUMN IF NOT EXISTS pickup_persons_json JSONB NOT NULL DEFAULT '[]'::jsonb`;
    await sql`ALTER TABLE consent_forms ADD COLUMN IF NOT EXISTS consent_confirmed BOOLEAN NOT NULL DEFAULT FALSE`;
    await sql`ALTER TABLE consent_forms ADD COLUMN IF NOT EXISTS consent_confirmed_at TIMESTAMPTZ`;
    await sql`ALTER TABLE consent_forms ADD COLUMN IF NOT EXISTS consent_text_version TEXT NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE consent_forms ADD COLUMN IF NOT EXISTS tg_username TEXT NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE consent_forms ADD COLUMN IF NOT EXISTS tg_full_name TEXT NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE consent_forms ADD COLUMN IF NOT EXISTS ip_address TEXT NOT NULL DEFAULT ''`;

    await sql`
        CREATE INDEX IF NOT EXISTS idx_consent_forms_key_updated
        ON consent_forms (form_key, updated_at DESC)
    `;

    consentSchemaEnsured = true;
}

function getConsentWebAppUrl() {
    const base = String(process.env.WEBAPP_URL || '').trim().replace(/\/+$/, '');
    if (!base) return '';
    return `${base}/consent.html`;
}

function normalizePickupPersonsList(rawList) {
    if (!Array.isArray(rawList)) return { list: [], error: null };
    const cleaned = [];
    for (const item of rawList.slice(0, 10)) {
        const fullName = String(item?.full_name || '').trim().slice(0, 200);
        const phone = String(item?.phone || '').trim().slice(0, 60);
        if (!fullName && !phone) continue;
        if (!fullName) {
            return { list: [], error: 'Укажите Ф.И.О. для каждого добавленного доверенного лица' };
        }
        if (!phone) {
            return { list: [], error: 'Укажите контактный телефон для каждого добавленного доверенного лица' };
        }
        cleaned.push({ full_name: fullName, phone });
    }
    return { list: cleaned, error: null };
}

function parsePickupPersonsFromRow(row) {
    const rawJson = row?.pickup_persons_json;
    let parsed = rawJson;
    if (typeof rawJson === 'string') {
        try { parsed = JSON.parse(rawJson); } catch { parsed = []; }
    }
    if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed
            .map(item => ({
                full_name: String(item?.full_name || '').trim(),
                phone: String(item?.phone || '').trim()
            }))
            .filter(item => item.full_name || item.phone);
    }
    const legacy = String(row?.pickup_persons || '').trim();
    if (!legacy) return [];
    return legacy
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            const parts = line.split(/\s*[—–]\s*|\s*,\s*(?=[+\d(])/);
            if (parts.length >= 2) {
                return { full_name: parts[0].replace(/^\d+\.\s*/, '').trim(), phone: parts.slice(1).join(', ').trim() };
            }
            return { full_name: line, phone: '' };
        });
}

function formatPickupPersonsText(list) {
    if (!Array.isArray(list) || list.length === 0) return '';
    return list
        .map(p => (p.phone ? `${p.full_name} — ${p.phone}` : p.full_name))
        .join('\n');
}

function formatDateTimeExact(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    const dd = d.getDate().toString().padStart(2, '0');
    const mm = (d.getMonth() + 1).toString().padStart(2, '0');
    const yyyy = d.getFullYear();
    const hh = d.getHours().toString().padStart(2, '0');
    const min = d.getMinutes().toString().padStart(2, '0');
    const sec = d.getSeconds().toString().padStart(2, '0');
    return `${dd}.${mm}.${yyyy} ${hh}:${min}:${sec}`;
}

function extractClientIp(req) {
    const fwd = req?.headers?.['x-forwarded-for'];
    const raw = Array.isArray(fwd) ? fwd[0] : String(fwd || req?.headers?.['x-real-ip'] || '');
    return raw.split(',')[0].trim().slice(0, 64);
}

module.exports = {
    CONSENT_FORM_KEY,
    CONSENT_FORM_TITLE,
    CONSENT_FORM_SUBTITLE,
    CONSENT_TEXT_VERSION,
    CONSENT_AGREEMENT_TEXT,
    ensureConsentTables,
    getConsentWebAppUrl,
    normalizePickupPersonsList,
    parsePickupPersonsFromRow,
    formatPickupPersonsText,
    formatDateTimeExact,
    extractClientIp
};
