import i18next from 'i18next';
import tr from './tr.js';

// Arka uç yalnızca Türkçe: başka bir dil kaydı yüklenmez.
const resources = {
	tr: {
		translation: tr,
	},
};

i18next.init({
	lng: 'tr',
	fallbackLng: 'tr',
	resources,
});

export const t = (key, values) => i18next.t(key, values);

export default i18next;
