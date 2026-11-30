import {createI18n} from 'vue-i18n';
import tr from './tr.js'

// Arayüz yalnızca Türkçe: başka bir dil kaydı yüklenmez.
const i18n = createI18n({
    legacy: false,
    locale: 'tr',
    fallbackLocale: 'tr',
    messages: {
        tr,
    },
});

export default i18n;
