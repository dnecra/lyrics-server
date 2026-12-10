/**
 * Small text helpers shared by the server-side lyrics and provider modules.
 * Keeping them here avoids three slightly different copies drifting apart.
 */

function hasJapanese(text) {
    if (!text || typeof text !== 'string') return false;
    return /[\u3040-\u30FF]/.test(text);
}

function hasKorean(text) {
    if (!text || typeof text !== 'string') return false;
    return /[\uAC00-\uD7A3]/.test(text);
}

function hasChinese(text) {
    if (!text || typeof text !== 'string') return false;
    return /[\u4E00-\u9FFF]/.test(text);
}

function normalizeExcludedLanguageCodes(input) {
    const values = Array.isArray(input)
        ? input
        : String(input || '')
            .split(/[,\s]+/g)
            .filter(Boolean);

    return Array.from(new Set(values
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean)));
}

/**
 * Calculate Jaro-Winkler similarity between two strings (0..1).
 */
function jaroWinkler(str1, str2) {
    if (str1 === str2) return 1.0;
    if (!str1 || !str2 || str1.length === 0 || str2.length === 0) return 0.0;
    const s1 = str1.toLowerCase();
    const s2 = str2.toLowerCase();
    const matchWindow = Math.floor(Math.max(s1.length, s2.length) / 2) - 1;
    let matches = 0;
    const s1Matches = new Array(s1.length).fill(false);
    const s2Matches = new Array(s2.length).fill(false);
    for (let i = 0; i < s1.length; i++) {
        const start = Math.max(0, i - matchWindow);
        const end = Math.min(i + matchWindow + 1, s2.length);
        for (let j = start; j < end; j++) {
            if (s2Matches[j] || s1[i] !== s2[j]) continue;
            s1Matches[i] = true;
            s2Matches[j] = true;
            matches++;
            break;
        }
    }
    if (matches === 0) return 0.0;
    let transpositions = 0;
    let k = 0;
    for (let i = 0; i < s1.length; i++) {
        if (!s1Matches[i]) continue;
        while (!s2Matches[k]) k++;
        if (s1[i] !== s2[k]) transpositions++;
        k++;
    }
    const jaro = (matches / s1.length + matches / s2.length + (matches - transpositions / 2) / matches) / 3.0;
    let prefix = 0;
    const maxPrefix = Math.min(4, Math.min(s1.length, s2.length));
    for (let i = 0; i < maxPrefix; i++) {
        if (s1[i] === s2[i]) prefix++;
        else break;
    }
    return jaro + (prefix * 0.1 * (1 - jaro));
}

module.exports = {
    hasJapanese,
    hasKorean,
    hasChinese,
    normalizeExcludedLanguageCodes,
    jaroWinkler
};
