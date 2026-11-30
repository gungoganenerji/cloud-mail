<template>
  <el-config-provider :locale="trTr">
    <router-view/>
  </el-config-provider>
</template>
<script setup>
import {useI18n} from "vue-i18n";
import {useSettingStore} from "@/store/setting.js";
import trTr from 'element-plus/es/locale/lang/tr';
import('@/icons/index.js')

const settingStore = useSettingStore()
const {locale} = useI18n()
// Arayüz dili sabittir: yalnızca Türkçe.
settingStore.lang = 'tr'
locale.value = 'tr'
</script>
