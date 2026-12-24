const MESSAGE_TYPE_LABELS = {
    text: 'Текст',
    photo: 'Фото',
    document: 'Документ',
    voice: 'Голосовое',
    audio: 'Аудио',
    video: 'Видео',
    video_note: 'Видеосообщение',
    other: 'Сообщение'
};

let schemaEnsured = false;

async function ensureMessageTables(sql) {
    if (schemaEnsured) return;

    await sql`ALTER TABLE history ADD COLUMN IF NOT EXISTS request_reply BOOLEAN DEFAULT FALSE`;
    await sql`ALTER TABLE history ADD COLUMN IF NOT EXISTS photo_file_id TEXT`;

    await sql`
        CREATE TABLE IF NOT EXISTS parent_messages (
            id SERIAL PRIMARY KEY,
            telegram_id BIGINT NOT NULL,
            direction TEXT NOT NULL DEFAULT 'in',
            history_id INTEGER,
            reply_to_message_id INTEGER,
            sender_admin_id BIGINT,
            sender_tg_name TEXT DEFAULT '',
            sender_tg_username TEXT DEFAULT '',
            message_type TEXT NOT NULL DEFAULT 'text',
            message_text TEXT DEFAULT '',
            file_id TEXT,
            file_name TEXT,
            mime_type TEXT,
            telegram_message_id BIGINT,
            media_group_id TEXT,
            is_read BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `;

    await sql`CREATE INDEX IF NOT EXISTS idx_parent_messages_tg_created ON parent_messages (telegram_id, created_at DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_parent_messages_history ON parent_messages (history_id)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_parent_messages_dir_read ON parent_messages (direction, is_read)`;

    await sql`
        CREATE TABLE IF NOT EXISTS parent_reply_state (
            telegram_id BIGINT PRIMARY KEY,
            history_id INTEGER NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `;

    schemaEnsured = true;
}

function buildParentProfilesMap(parentRows) {
    const map = new Map();
    for (const p of parentRows) {
        const tgId = String(p.telegram_id);
        let profile = map.get(tgId);
        if (!profile) {
            profile = {
                telegram_id: tgId,
                parent_full_name: p.parent_full_name || '',
                phone: p.phone || '',
                email: p.email || '',
                children: [],
                classes: []
            };
            map.set(tgId, profile);
        }
        if (!profile.parent_full_name && p.parent_full_name) {
            profile.parent_full_name = p.parent_full_name;
        }
        if (!profile.phone && p.phone) {
            profile.phone = p.phone;
        }
        const childName = (p.child_full_name || '').trim();
        const schoolClass = (p.school_class || '').trim();
        const dup = profile.children.some(
            c => c.child_full_name === childName && c.school_class === schoolClass
        );
        if (!dup && (childName || schoolClass)) {
            profile.children.push({
                child_full_name: childName || 'Без имени',
                school_class: schoolClass || '—',
                student_status: p.student_status || 'present'
            });
        }
        if (schoolClass && !profile.classes.includes(schoolClass)) {
            profile.classes.push(schoolClass);
        }
    }
    return map;
}

function formatDateTime(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getDate().toString().padStart(2, '0')}.${(d.getMonth() + 1).toString().padStart(2, '0')}.${d.getFullYear()} ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}

function formatChildrenText(profile) {
    if (!profile || !profile.children || profile.children.length === 0) {
        return 'Не зарегистрирован в базе';
    }
    return profile.children
        .map(c => `${c.child_full_name} (${c.school_class})`)
        .join('; ');
}

function extractIncomingMessagePayload(msg) {
    if (!msg) return null;

    if (typeof msg.text === 'string' && msg.text.trim()) {
        return {
            message_type: 'text',
            message_text: msg.text.trim(),
            file_id: null,
            file_name: null,
            mime_type: null
        };
    }

    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const largest = msg.photo[msg.photo.length - 1];
        return {
            message_type: 'photo',
            message_text: (msg.caption || '').trim(),
            file_id: largest.file_id,
            file_name: `photo_${msg.message_id || Date.now()}.jpg`,
            mime_type: 'image/jpeg'
        };
    }

    if (msg.document) {
        return {
            message_type: 'document',
            message_text: (msg.caption || '').trim(),
            file_id: msg.document.file_id,
            file_name: msg.document.file_name || `document_${msg.message_id || Date.now()}`,
            mime_type: msg.document.mime_type || 'application/octet-stream'
        };
    }

    if (msg.voice) {
        return {
            message_type: 'voice',
            message_text: (msg.caption || '').trim(),
            file_id: msg.voice.file_id,
            file_name: `voice_${msg.message_id || Date.now()}.ogg`,
            mime_type: msg.voice.mime_type || 'audio/ogg'
        };
    }

    if (msg.audio) {
        return {
            message_type: 'audio',
            message_text: (msg.caption || '').trim(),
            file_id: msg.audio.file_id,
            file_name: msg.audio.file_name || `audio_${msg.message_id || Date.now()}.mp3`,
            mime_type: msg.audio.mime_type || 'audio/mpeg'
        };
    }

    if (msg.video) {
        return {
            message_type: 'video',
            message_text: (msg.caption || '').trim(),
            file_id: msg.video.file_id,
            file_name: msg.video.file_name || `video_${msg.message_id || Date.now()}.mp4`,
            mime_type: msg.video.mime_type || 'video/mp4'
        };
    }

    if (msg.video_note) {
        return {
            message_type: 'video_note',
            message_text: '',
            file_id: msg.video_note.file_id,
            file_name: `video_note_${msg.message_id || Date.now()}.mp4`,
            mime_type: 'video/mp4'
        };
    }

    if (msg.contact) {
        const contactName = [msg.contact.first_name, msg.contact.last_name].filter(Boolean).join(' ');
        return {
            message_type: 'other',
            message_text: `[Контакт: ${contactName} ${msg.contact.phone_number || ''}]`.trim(),
            file_id: null,
            file_name: null,
            mime_type: null
        };
    }

    if (msg.sticker) {
        return {
            message_type: 'other',
            message_text: `[Стикер ${msg.sticker.emoji || ''}]`.trim(),
            file_id: null,
            file_name: null,
            mime_type: null
        };
    }

    if (msg.location) {
        return {
            message_type: 'other',
            message_text: `[Геолокация: ${msg.location.latitude}, ${msg.location.longitude}]`,
            file_id: null,
            file_name: null,
            mime_type: null
        };
    }

    return null;
}

module.exports = {
    MESSAGE_TYPE_LABELS,
    ensureMessageTables,
    buildParentProfilesMap,
    formatDateTime,
    formatChildrenText,
    extractIncomingMessagePayload
};
