import dayjs from 'dayjs'
import 'dayjs/locale/tr'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import {useSettingStore} from "@/store/setting.js";
const settingStore = useSettingStore();
dayjs.extend(utc)
dayjs.extend(timezone)
// Arayüz yalnızca Türkçe: tarihler her zaman Türkçe biçimlenir.
settingStore.lang = 'tr'
dayjs.locale('tr')
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function fromNow(date) {
    const d = dayjs.utc(date).tz(timeZone);
    const now = dayjs();
    const diffSeconds = now.diff(d, 'second');
    const diffMinutes = now.diff(d, 'minute');
    const diffHours = now.diff(d, 'hour');
    const isToday = now.isSame(d, 'day');

    if (isToday) {
        if (diffSeconds < 60) return 'Az önce';
        if (diffMinutes < 60) return `${diffMinutes} dk önce`;
        if (diffHours < 2) return '1 sa önce';
        return d.format('HH:mm');
    }

    if (now.subtract(1, 'day').isSame(d, 'day')) {
        return 'Dün';
    }

    return d.year() === now.year()
        ? d.format('D MMM')
        : d.format('DD.MM.YYYY');
}

export function updateNow(date) {
    const d = dayjs.utc(date).tz(timeZone);
    const now = dayjs();
    const diffSeconds = now.diff(d, 'second');
    const diffMinutes = now.diff(d, 'minute');
    const diffHours = now.diff(d, 'hour');
    if (now.isSame(d, 'day')) {
        if (diffSeconds < 60) return 'Az önce';
        if (diffMinutes < 60) return `${diffMinutes} dk önce`;
        if (diffHours < 2) return '1 sa önce';
        return d.format('HH:mm');
    }
}

export function formatDetailDate(time) {
    const d = dayjs.utc(time).tz(timeZone);
    const now = dayjs();

    const isSameYear = now.year() === d.year();

    return isSameYear
        ? d.format('D MMM HH:mm')
        : d.format('D MMM YYYY HH:mm');
}

export function tzDayjs(time) {
    return dayjs.utc(time).tz(timeZone)
}

export function toUtc(time) {
    return dayjs(time).utc()
}

export function setExtend(lang) {
    dayjs.locale(lang || 'tr')
}
