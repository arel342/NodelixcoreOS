// ============================================================================
// validate.js — validator schema kecil (tanpa dependensi) + validasi jalur/nama.
// Dipakai registry untuk memeriksa argumen dari model SEBELUM ada efek samping.
// ============================================================================
const CONTROL = /[\x00-\x1f\x7f]/;

// ---------- Validator schema kecil (tanpa dependensi) ----------
function typeName(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
    return typeof v;
}

function checkType(schema, v) {
    const t = schema.type;
    switch (t) {
        case 'boolean': return typeof v === 'boolean';
        case 'string': return typeof v === 'string';
        case 'number': return typeof v === 'number' && Number.isFinite(v);
        case 'integer': return typeof v === 'number' && Number.isInteger(v);
        case 'array': return Array.isArray(v);
        case 'object': return v != null && typeof v === 'object' && !Array.isArray(v);
        default: return true;
    }
}

function validateValue(schema, value, path, errors) {
    const at = path || '(akar)';
    if (value === null || value === undefined) {
        if (schema.nullable) return;
        errors.push(`${at} tidak boleh kosong`);
        return;
    }
    if (!checkType(schema, value)) {
        errors.push(`${at} harus bertipe ${schema.type} (diterima: ${typeName(value)})`);
        return;
    }
    if (schema.type === 'string') {
        if (schema.minLength != null && value.length < schema.minLength) errors.push(`${at} minimal ${schema.minLength} karakter`);
        if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${at} maksimal ${schema.maxLength} karakter`);
        if (schema.pattern && !(new RegExp(schema.pattern).test(value))) errors.push(`${at} formatnya tidak valid`);
        if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} harus salah satu dari: ${schema.enum.join(', ')}`);
    }
    if (schema.type === 'number' || schema.type === 'integer') {
        if (schema.minimum != null && value < schema.minimum) errors.push(`${at} minimal ${schema.minimum}`);
        if (schema.maximum != null && value > schema.maximum) errors.push(`${at} maksimal ${schema.maximum}`);
        if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} harus salah satu dari: ${schema.enum.join(', ')}`);
    }
    if (schema.type === 'array') {
        if (schema.minItems != null && value.length < schema.minItems) errors.push(`${at} minimal ${schema.minItems} item`);
        if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${at} maksimal ${schema.maxItems} item`);
        if (schema.items) value.forEach((v, i) => validateValue(schema.items, v, `${at}[${i}]`, errors));
    }
    if (schema.type === 'object') {
        const props = schema.properties || {};
        for (const req of schema.required || []) {
            if (!Object.prototype.hasOwnProperty.call(value, req) || value[req] === undefined || value[req] === null)
                errors.push(`${at}.${req} wajib diisi`);
        }
        for (const [k, v] of Object.entries(value)) {
            if (CONTROL.test(k)) { errors.push(`${at} berisi nama parameter tidak valid`); continue; }
            if (!props[k]) {
                if (schema.additionalProperties === true) continue;
                errors.push(`parameter tidak dikenal: ${at === '(akar)' ? k : at + '.' + k}`);
                continue;
            }
            if (v === undefined) continue;
            validateValue(props[k], v, at === '(akar)' ? k : `${at}.${k}`, errors);
        }
    }
}

function validate(schema, args) {
    const errors = [];
    validateValue(schema, args, '(akar)', errors);
    if (errors.length) {
        const e = new Error(errors.slice(0, 6).join('; '));
        e.code = 'INVALID_ARGS';
        e.status = 400;
        throw e;
    }
    return args;
}

// ---------- Validasi jalur relatif ----------
function safeRelPath(value, { allowEmpty = false } = {}) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) { if (allowEmpty) return ''; throw Object.assign(new Error('Jalur wajib diisi.'), { code: 'INVALID_PATH', status: 400 }); }
    if (raw.length > 300) throw Object.assign(new Error('Jalur terlalu panjang (maksimum 300 karakter).'), { code: 'INVALID_PATH', status: 400 });
    if (CONTROL.test(raw)) throw Object.assign(new Error('Jalur mengandung karakter kontrol.'), { code: 'INVALID_PATH', status: 400 });
    if (raw.includes('\\')) throw Object.assign(new Error('Gunakan garis miring "/" pada jalur.'), { code: 'INVALID_PATH', status: 400 });
    if (raw.startsWith('/')) throw Object.assign(new Error('Gunakan jalur relatif dari folder penyimpanan, bukan jalur absolut.'), { code: 'INVALID_PATH', status: 400 });
    const parts = raw.replace(/^\.\//, '').replace(/\/+$/, '').split('/');
    if (parts.some(p => p === '..' || p === '' || p === '.')) throw Object.assign(new Error('Jalur tidak boleh mengandung "." atau "..".'), { code: 'INVALID_PATH', status: 400 });
    if (parts.some(p => p.length > 100)) throw Object.assign(new Error('Satu bagian jalur maksimum 100 karakter.'), { code: 'INVALID_PATH', status: 400 });
    return parts.join('/');
}

function safeName(value) {
    const s = String(value == null ? '' : value).trim();
    if (!s) throw Object.assign(new Error('Nama wajib diisi.'), { code: 'INVALID_NAME', status: 400 });
    if (s.length > 100 || CONTROL.test(s) || /[\\/]/.test(s) || s === '.' || s === '..')
        throw Object.assign(new Error('Nama tidak valid (tanpa "/", "\\", atau karakter kontrol; maksimum 100 karakter).'), { code: 'INVALID_NAME', status: 400 });
    return s;
}

module.exports = { CONTROL, validate, validateValue, safeRelPath, safeName };
