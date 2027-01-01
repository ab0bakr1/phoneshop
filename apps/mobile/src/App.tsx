import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
import { useEffect, useState } from 'react';
import { I18nManager, Pressable, SafeAreaView, ScrollView, StatusBar, StyleSheet, Text, TextInput, useColorScheme, View } from 'react-native';
import { Customer } from './Customer';
import { menuFor } from './menu';
import { createSubmit, statusLabel } from './orders';
import { ApiError, createSession } from './session';
import { colors, parseChoice, radius, resolveScheme, space, themeChoices, type ThemeChoice } from './theme';

// Direction is set per style below, so switching language needs no restart.
I18nManager.allowRTL(false);
I18nManager.swapLeftAndRightInRTL(false);

const baseUrl = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3001';
if (!__DEV__ && !baseUrl.startsWith('https://')) throw new Error('HTTPS required'); // SRS 15.1
const KEY = 'session';
let locale: 'ar' | 'en' = 'ar';
let signedOut = () => {};
const session = createSession({
  baseUrl, fetch: (...a) => fetch(...a), locale: () => locale, onSignedOut: () => signedOut(),
  store: {
    get: () => SecureStore.getItemAsync(KEY),
    set: (v) => SecureStore.setItemAsync(KEY, v, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }),
    clear: () => SecureStore.deleteItemAsync(KEY),
  },
});
const submit = createSubmit(Crypto.randomUUID, session.request);
const T = {
  ar: { phone: 'رقم الهاتف', password: 'كلمة المرور', current: 'كلمة المرور الحالية', next: 'كلمة المرور الجديدة', login: 'دخول', save: 'حفظ', logout: 'خروج', retry: 'إعادة المحاولة', soon: 'قريباً', offline: 'تعذر الاتصال بالخادم', other: 'English', theme: 'المظهر', system: 'تلقائي', light: 'فاتح', dark: 'داكن' },
  en: { phone: 'Phone', password: 'Password', current: 'Current password', next: 'New password', login: 'Sign in', save: 'Save', logout: 'Sign out', retry: 'Retry', soon: 'Soon', offline: 'Cannot reach the server', other: 'العربية', theme: 'Theme', system: 'Auto', light: 'Light', dark: 'Dark' },
};
type Me = { permissions: string[]; mustChangePassword: boolean };

export default function App() {
  const [lang, setLang] = useState<'ar' | 'en'>('ar');
  const [me, setMe] = useState<Me | null | undefined>(undefined); // undefined: loading or offline
  const [a, setA] = useState(''), [b, setB] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [signup, setSignup] = useState(false), [name, setName] = useState(''), [code, setCode] = useState<string | null>(null);
  const [guest, setGuest] = useState(false), [browsed, setBrowsed] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>('system');
  const scheme = resolveScheme(theme, useColorScheme());
  const c = colors[scheme];
  const s = styles(c);
  useEffect(() => { SecureStore.getItemAsync('theme').then((v) => setTheme(parseChoice(v))).catch(() => {}); }, []);
  const nextTheme = () => {
    const next = themeChoices[(themeChoices.indexOf(theme) + 1) % themeChoices.length]!;
    setTheme(next);
    SecureStore.setItemAsync('theme', next).catch(() => {});
  };
  const t = T[lang];
  locale = lang;
  const text = { color: c.text, textAlign: lang === 'ar' ? 'right' : 'left', writingDirection: lang === 'ar' ? 'rtl' : 'ltr' } as const;

  const load = async () => setMe((await session.hasSession()) ? await session.request<Me>('GET', '/auth/me') : null);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await work(); setA(''); setB(''); }
    catch (e) { setError(e instanceof ApiError && e.message ? e.message : T[locale].offline); }
    finally { setBusy(false); }
  };
  useEffect(() => { signedOut = () => { setMe(null); setGuest(false); setBrowsed(false); }; void run(load); }, []);

  const button = (label: string, press: () => void, key?: string, tone?: 'quiet' | 'danger') => (
    <Pressable key={key} accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={press}
      style={[s.button, tone === 'quiet' && s.quiet, tone === 'danger' && s.danger, busy && s.busy]}>
      <Text style={[s.buttonText, tone === 'quiet' && s.quietText, tone === 'danger' && s.dangerText]}>{label}</Text>
    </Pressable>
  );
  const input = (value: string, set: (v: string) => void, hint: string, secret = true, keyboard: 'default' | 'phone-pad' = secret ? 'default' : 'phone-pad') => (
    <TextInput style={[s.input, text]} value={value} onChangeText={set} placeholder={hint} placeholderTextColor={c['text-muted']} keyboardAppearance={scheme}
      secureTextEntry={secret} keyboardType={keyboard} autoCapitalize="none" />
  );

  const L = (ar: string, en: string) => (lang === 'ar' ? ar : en);
  const register = (skipVerification: boolean) => run(async () => {
    const r = await session.request<{ otpRequired: boolean }>('POST', '/shop/register', { fullName: name, phone: a, password: b,
      language: lang, ...(skipVerification ? { skipVerification } : code && { code }) });
    if (r.otpRequired) { setCode(''); throw new ApiError(400, '', L('أدخل رمز التحقق', 'Enter the code')); }
    await session.login(a, b); setSignup(false); setCode(null); await load();
  });

  return (
    <SafeAreaView style={s.root}>
      <StatusBar barStyle={scheme === 'dark' ? 'light-content' : 'dark-content'} />
      <ScrollView contentContainerStyle={s.page} keyboardShouldPersistTaps="handled">
        {button(t.other, () => setLang(lang === 'ar' ? 'en' : 'ar'), 'lang', 'quiet')}
        {button(`${t.theme}: ${t[theme]}`, nextTheme, 'theme', 'quiet')}
        {!!error && <Text style={[text, s.error]}>{error}</Text>}
        {me === undefined && !busy && button(t.retry, () => run(load))}
        {me === null && !guest && button(L('تصفح دون حساب', 'Browse without an account'), () => { setGuest(true); setBrowsed(true); })}
        {me === null && !guest && signup && <>
          {input(name, setName, L('الاسم', 'Name'), false, 'default')}{input(a, setA, t.phone, false)}{input(b, setB, t.password)}
          {code !== null && input(code, setCode, L('رمز التحقق', 'Code'), false)}
          {button(L('إنشاء الحساب', 'Create account'), () => register(false))}
          {code !== null && button(L('متابعة دون تحقق', 'Continue without code'), () => register(true))}
          {button(L('لدي حساب', 'I have an account'), () => setSignup(false), undefined, 'quiet')}
        </>}
        {me === null && !guest && !signup && <>
          {button(L('حساب جديد', 'New account'), () => setSignup(true), undefined, 'quiet')}
          {input(a, setA, t.phone, false)}{input(b, setB, t.password)}
          {button(t.login, () => run(async () => { await session.login(a, b); await load(); }))}
        </>}
        {me?.mustChangePassword && <>
          {input(a, setA, t.current)}{input(b, setB, t.next)}
          {button(t.save, () => run(async () => {
            await session.request('POST', '/auth/change-password', { currentPassword: a, newPassword: b }); await load(); }))}
        </>}
        {/* stays mounted through sign-in so the cart survives */}
        {(me === null ? browsed : me && !me.mustChangePassword && me.permissions.length === 0) && (
          <View style={[s.group, me === null && !guest && s.hidden]}>
            <Customer guest={me === null} signIn={() => setGuest(false)} ui={{ L, button, run, submit, status: (c) => statusLabel(c, lang === 'ar'), imageUrl: (id) => `${baseUrl}/shop/images/${id}`,
          get: (p) => session.request('GET', p), input: (v, set, hint) => input(v, set, hint, false, 'default'),
          text: (v, key) => <Text key={key} style={[s.item, text]}>{v}</Text> }} />
          </View>)}
        {me && !me.mustChangePassword && me.permissions.length > 0 && menuFor(me.permissions).map((i) => (
          <Text key={i.key} style={[s.item, text]}>{i[lang]} ({t.soon})</Text>
        ))}
        {me && button(t.logout, () => run(async () => { try { await session.logout(); } catch { /* signed out locally */ } }), undefined, 'danger')}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = (c: (typeof colors)['light']) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg }, group: { gap: space[3] }, hidden: { display: 'none' },
  page: { padding: space[4], paddingTop: 56, gap: space[3] },
  input: { backgroundColor: c.surface, borderWidth: 1, borderColor: c.border, borderRadius: radius.sm, padding: space[3] },
  button: { backgroundColor: c.primary, borderWidth: 1, borderColor: c.primary, borderRadius: radius.sm, padding: space[3], alignItems: 'center' },
  buttonText: { color: c['on-primary'] }, busy: { opacity: 0.5 },
  quiet: { backgroundColor: 'transparent' }, quietText: { color: c.primary },
  danger: { backgroundColor: 'transparent', borderColor: c.danger }, dangerText: { color: c.danger },
  item: { fontSize: 18, padding: space[3], backgroundColor: c.surface, borderWidth: 1, borderColor: c.border, borderRadius: radius.md },
  error: { color: c.danger },
});
