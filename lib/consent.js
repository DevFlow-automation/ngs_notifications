const CONSENT_FORM_KEY = 'winter_dec21_jan17';
const CONSENT_FORM_TITLE = 'Согласие родителей (законных представителей)';
const CONSENT_FORM_SUBTITLE = 'с 21 декабря по 17 января';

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
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (form_key, telegram_id)
        )
    `;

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

module.exports = {
    CONSENT_FORM_KEY,
    CONSENT_FORM_TITLE,
    CONSENT_FORM_SUBTITLE,
    ensureConsentTables,
    getConsentWebAppUrl
};
