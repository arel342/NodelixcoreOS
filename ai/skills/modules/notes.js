// Skill catatan jangka panjang: save_note, list_notes, delete_note.
// Menyimpan & menghapus WAJIB konfirmasi (catatan masuk ke prompt, jadi harus disetujui manusia).
module.exports = ({ deps, has }) => {
    const available = () => (has(deps.notes, 'add') && deps.notes.enabled())
        ? { ok: true } : { ok: false, reason: 'Catatan AI tidak aktif (AI_NOTES_ENABLED=false).' };
    return {
        save_note: {
            description: 'Simpan satu catatan/preferensi pengguna agar diingat di percakapan berikutnya (mis. "panggil saya Farel", "relay 3 = lampu teras"). Hanya bila pengguna meminta mengingat sesuatu. Maksimum 300 karakter; JANGAN menyimpan password/kunci API.',
            parameters: {
                type: 'object',
                properties: { text: { type: 'string', minLength: 3, maxLength: 300, description: 'Isi catatan singkat.' } },
                required: ['text'], additionalProperties: false
            },
            normalize: args => ({ text: String(args.text).trim() }),
            target: () => 'catatan AI',
            available,
            policy: args => ({ mode: 'confirm', summary: `Simpan catatan AI: "${args.text.slice(0, 200)}"`, target: 'catatan AI' }),
            handler: async args => deps.notes.add(args.text)
        },
        list_notes: {
            description: 'Tampilkan semua catatan yang tersimpan beserta id-nya.',
            parameters: { type: 'object', properties: {}, required: [] },
            target: () => 'catatan AI',
            available,
            policy: () => ({ mode: 'auto' }),
            handler: async () => ({ notes: deps.notes.list() })
        },
        delete_note: {
            description: 'Hapus satu catatan berdasarkan id (lihat list_notes).',
            parameters: {
                type: 'object',
                properties: { id: { type: 'string', minLength: 2, maxLength: 40, description: 'Id catatan dari list_notes.' } },
                required: ['id'], additionalProperties: false
            },
            normalize: args => ({ id: String(args.id).trim() }),
            target: args => `catatan ${args.id}`,
            available,
            policy: args => ({ mode: 'confirm', summary: `Hapus catatan AI ${args.id}`, target: `catatan ${args.id}` }),
            handler: async args => deps.notes.remove(args.id)
        }
    };
};
