// Mail catalogue: every user-facing sentence the email builders compose, keyed by `Lang`.
// Entries are plain text. Builders add any markup and escape interpolated values with `esc`, so
// link labels are separate entries. `byLang` takes a `Record<Lang, ...>`, so a new language fails
// to compile until every entry is translated.
// The de/fr/es/it/nl/pt-BR/ru/uk/zh-Hans/ko entries are machine translations, not yet reviewed by a native speaker.

import type { Lang } from '../locale.js'

function byLang<Args extends unknown[]>(
  fns: Record<Lang, (...args: Args) => string>,
): (lang: Lang, ...args: Args) => string {
  return (lang, ...args) => fns[lang](...args)
}

// Shared by every class that carries an unsubscribe link (digest, mention).
export const stopEmails = byLang<[string]>({
  en: (url) => `Stop these emails: ${url}`,
  ja: (url) => `このメールの配信を停止する: ${url}`,
  de: (url) => `Diese E-Mails abbestellen: ${url}`,
  fr: (url) => `Se désabonner de ces e-mails : ${url}`,
  es: (url) => `Cancelar estos correos: ${url}`,
  it: (url) => `Annulla queste email: ${url}`,
  nl: (url) => `Deze e-mails stopzetten: ${url}`,
  'pt-BR': (url) => `Cancelar estes e-mails: ${url}`,
  ru: (url) => `Отписаться от этих писем: ${url}`,
  uk: (url) => `Відписатися від цих листів: ${url}`,
  'zh-Hans': (url) => `退订此类邮件：${url}`,
  ko: (url) => `이 메일 수신 중지: ${url}`,
})
/** Anchor text. The builder writes the anchor around it. */
export const stopEmailsLabel = byLang<[]>({
  en: () => 'Stop these emails',
  ja: () => 'このメールの配信を停止する',
  de: () => 'Diese E-Mails abbestellen',
  fr: () => 'Se désabonner de ces e-mails',
  es: () => 'Cancelar estos correos',
  it: () => 'Annulla queste email',
  nl: () => 'Deze e-mails stopzetten',
  'pt-BR': () => 'Cancelar estes e-mails',
  ru: () => 'Отписаться от этих писем',
  uk: () => 'Відписатися від цих листів',
  'zh-Hans': () => '退订此类邮件',
  ko: () => '이 메일 수신 중지',
})

// Shared footer from layout.ts. "Powered by <product>" is a mark, so it is left untranslated.
export const poweredBy = byLang<[string]>({
  en: (product) => `Powered by ${product}`,
  ja: (product) => `Powered by ${product}`,
  de: (product) => `Powered by ${product}`,
  fr: (product) => `Powered by ${product}`,
  es: (product) => `Powered by ${product}`,
  it: (product) => `Powered by ${product}`,
  nl: (product) => `Powered by ${product}`,
  'pt-BR': (product) => `Powered by ${product}`,
  ru: (product) => `Powered by ${product}`,
  uk: (product) => `Powered by ${product}`,
  'zh-Hans': (product) => `Powered by ${product}`,
  ko: (product) => `Powered by ${product}`,
})
// layout.ts: the line under every button, above the plain-text address.
export const buttonFallback = byLang<[]>({
  en: () => 'If the button does not work, open this address in your browser:',
  ja: () => 'ボタンを押せないときは、次のアドレスをブラウザで開いてください。',
  de: () => 'Falls die Schaltfläche nicht funktioniert, öffnen Sie diese Adresse im Browser:',
  fr: () => 'Si le bouton ne fonctionne pas, ouvrez cette adresse dans votre navigateur :',
  es: () => 'Si el botón no funciona, abre esta dirección en tu navegador:',
  it: () => 'Se il pulsante non funziona, apri questo indirizzo nel browser:',
  nl: () => 'Werkt de knop niet, open dan dit adres in je browser:',
  'pt-BR': () => 'Se o botão não funcionar, abra este endereço no navegador:',
  ru: () => 'Если кнопка не работает, откройте этот адрес в браузере:',
  uk: () => 'Якщо кнопка не працює, відкрийте цю адресу в браузері:',
  'zh-Hans': () => '如果按钮无法使用，请在浏览器中打开此地址：',
  ko: () => '버튼이 작동하지 않으면 브라우저에서 이 주소를 열어 주세요:',
})

// digest.ts: fallback label for unknown event types, the subject, and the per-row link label.
export const updatedFallback = byLang<[]>({
  en: () => 'Updated',
  ja: () => '更新',
  de: () => 'Aktualisiert',
  fr: () => 'Mis à jour',
  es: () => 'Actualizado',
  it: () => 'Aggiornato',
  nl: () => 'Bijgewerkt',
  'pt-BR': () => 'Atualizado',
  ru: () => 'Обновлено',
  uk: () => 'Оновлено',
  'zh-Hans': () => '已更新',
  ko: () => '업데이트됨',
})
export const digestSubject = byLang<[number]>({
  en: (n) => `Your digest: ${n} update${n === 1 ? '' : 's'}`,
  ja: (n) => `更新のまとめ（${n} 件）`,
  de: (n) => `Ihre Zusammenfassung: ${n} Aktualisierung${n === 1 ? '' : 'en'}`,
  fr: (n) => `Votre résumé : ${n} mise${n === 1 ? '' : 's'} à jour`,
  es: (n) => `Tu resumen: ${n} actualización${n === 1 ? '' : 'es'}`,
  it: (n) => `Il tuo riepilogo: ${n} aggiornamento${n === 1 ? '' : 'i'}`,
  nl: (n) => `Je overzicht: ${n} update${n === 1 ? '' : 's'}`,
  'pt-BR': (n) => `Seu resumo: ${n} atualização${n === 1 ? '' : 'ões'}`,
  ru: (n) => `Ваша сводка: обновлений — ${n}`,
  uk: (n) => `Ваш дайджест: оновлень — ${n}`,
  'zh-Hans': (n) => `摘要：${n} 条更新`,
  ko: (n) => `다이제스트: 업데이트 ${n}건`,
})
export const openLabel = byLang<[]>({
  en: () => 'open',
  ja: () => '開く',
  de: () => 'öffnen',
  fr: () => 'ouvrir',
  es: () => 'abrir',
  it: () => 'apri',
  nl: () => 'openen',
  'pt-BR': () => 'abrir',
  ru: () => 'открыть',
  uk: () => 'відкрити',
  'zh-Hans': () => '打开',
  ko: () => '열기',
})

// mention-builder.ts
export const andMore = byLang<[number]>({
  en: (n) => ` (and ${n} more)`,
  ja: (n) => `（ほか ${n} 件）`,
  de: (n) => ` (und ${n} weitere)`,
  fr: (n) => ` (et ${n} de plus)`,
  es: (n) => ` (y ${n} más)`,
  it: (n) => ` (e altri ${n})`,
  nl: (n) => ` (en nog ${n})`,
  'pt-BR': (n) => ` (e mais ${n})`,
  ru: (n) => ` (и ещё ${n})`,
  uk: (n) => ` (і ще ${n})`,
  'zh-Hans': (n) => `（另外 ${n} 条）`,
  ko: (n) => ` (외 ${n}건)`,
})
export const untitledPage = byLang<[]>({
  en: () => 'a page',
  ja: () => '無題のページ',
  de: () => 'eine Seite',
  fr: () => 'une page',
  es: () => 'una página',
  it: () => 'una pagina',
  nl: () => 'een pagina',
  'pt-BR': () => 'uma página',
  ru: () => 'страница',
  uk: () => 'сторінка',
  'zh-Hans': () => '一个页面',
  ko: () => '페이지',
})
export const mentionSubject = byLang<[string, string]>({
  en: (title, more) => `You were mentioned in "${title}"${more}`,
  ja: (title, more) => `「${title}」でメンションされました${more}`,
  de: (title, more) => `Du wurdest in „${title}“ erwähnt${more}`,
  fr: (title, more) => `Vous avez été mentionné(e) dans « ${title} »${more}`,
  es: (title, more) => `Te mencionaron en «${title}»${more}`,
  it: (title, more) => `Sei stato menzionato in "${title}"${more}`,
  nl: (title, more) => `Je bent genoemd in "${title}"${more}`,
  'pt-BR': (title, more) => `Você foi mencionado em "${title}"${more}`,
  ru: (title, more) => `Вас упомянули в «${title}»${more}`,
  uk: (title, more) => `Вас згадали в «${title}»${more}`,
  'zh-Hans': (title, more) => `有人在《${title}》中提到了你${more}`,
  ko: (title, more) => `"${title}"에서 회원님이 언급되었습니다${more}`,
})
/** `title` is raw in the text part and an escaped `<strong>` in the HTML part. */
export const mentionSentence = byLang<[string, string]>({
  en: (title, more) => `You were mentioned in "${title}"${more}.`,
  ja: (title, more) => `「${title}」でメンションされました${more}。`,
  de: (title, more) => `Du wurdest in „${title}“ erwähnt${more}.`,
  fr: (title, more) => `Vous avez été mentionné(e) dans « ${title} »${more}.`,
  es: (title, more) => `Te mencionaron en «${title}»${more}.`,
  it: (title, more) => `Sei stato menzionato in "${title}"${more}.`,
  nl: (title, more) => `Je bent genoemd in "${title}"${more}.`,
  'pt-BR': (title, more) => `Você foi mencionado em "${title}"${more}.`,
  ru: (title, more) => `Вас упомянули в «${title}»${more}.`,
  uk: (title, more) => `Вас згадали в «${title}»${more}.`,
  'zh-Hans': (title, more) => `有人在《${title}》中提到了你${more}。`,
  ko: (title, more) => `"${title}"에서 회원님이 언급되었습니다${more}.`,
})
export const openThePage = byLang<[]>({
  en: () => 'Open the page',
  ja: () => 'ページを開く',
  de: () => 'Seite öffnen',
  fr: () => 'Ouvrir la page',
  es: () => 'Abrir la página',
  it: () => 'Apri la pagina',
  nl: () => 'Open de pagina',
  'pt-BR': () => 'Abrir a página',
  ru: () => 'Открыть страницу',
  uk: () => 'Відкрити сторінку',
  'zh-Hans': () => '打开页面',
  ko: () => '페이지 열기',
})
// security-builder.ts: recovery codes generated / used. Bodies are text with blank lines between
// paragraphs. The builder turns them into <p> elements for the HTML part.
export const recoveryFooter = byLang<[]>({
  en: () => 'If this was not you, sign in, change your password and create a new set of recovery codes.',
  ja: () => '心当たりがない場合は、サインインしてパスワードを変更し、リカバリーコードを再発行してください。',
  de: () => 'Wenn Sie das nicht waren, melden Sie sich an, ändern Sie Ihr Passwort und erzeugen Sie neue Wiederherstellungscodes.',
  fr: () => 'Si ce n\'était pas vous, connectez-vous, changez votre mot de passe et régénérez vos codes de récupération.',
  es: () => 'Si no fuiste tú, inicia sesión, cambia tu contraseña y genera nuevos códigos de recuperación.',
  it: () => 'Se non sei stato tu, accedi, cambia la password e rigenera i codici di recupero.',
  nl: () => 'Als jij dit niet was, log dan in, wijzig je wachtwoord en genereer nieuwe herstelcodes.',
  'pt-BR': () => 'Se não foi você, entre na sua conta, altere sua senha e gere novos códigos de recuperação.',
  ru: () => 'Если это были не вы, войдите в систему, смените пароль и создайте новые коды восстановления.',
  uk: () => 'Якщо це були не ви, увійдіть, змініть пароль і створіть нові коди відновлення.',
  'zh-Hans': () => '如果这不是你本人的操作，请登录后修改密码并重新生成恢复码。',
  ko: () => '본인이 아니라면 로그인하여 비밀번호를 변경하고 복구 코드를 재발급하세요.',
})
export const recoveryMintedSubject = byLang<[]>({
  en: () => 'Recovery codes were created for your account',
  ja: () => 'アカウントのリカバリーコードが作成されました',
  de: () => 'Für Ihr Konto wurden Wiederherstellungscodes erstellt',
  fr: () => 'Des codes de récupération ont été créés pour votre compte',
  es: () => 'Se crearon códigos de recuperación para tu cuenta',
  it: () => 'Sono stati creati codici di recupero per il tuo account',
  nl: () => 'Er zijn herstelcodes aangemaakt voor je account',
  'pt-BR': () => 'Códigos de recuperação foram criados para sua conta',
  ru: () => 'Для вашей учётной записи созданы коды восстановления',
  uk: () => 'Для вашого облікового запису створено коди відновлення',
  'zh-Hans': () => '你的账户已生成新的恢复码',
  ko: () => '계정에 대한 복구 코드가 생성되었습니다',
})
export const recoveryMintedBody = byLang<[]>({
  en: () =>
    'A new set of recovery codes was created for your account. Any earlier set has stopped working.\n\n'
    + 'Keep the codes somewhere you can reach without your phone. When you cannot use your second factor, one code signs you in once in its place; your other codes and second factors keep working.',
  ja: () =>
    'アカウントの新しいリカバリーコードが作成されました。以前のコードはすべて使えなくなりました。\n\n'
    + 'コードは、スマートフォンがなくても見られる場所に保管してください。2 要素認証を使えないときは、コード 1 本で 1 回だけ、2 要素認証の代わりにサインインできます。残りのコードと登録済みの 2 要素認証はそのまま使えます。',
  de: () =>
    'Für Ihr Konto wurde ein neuer Satz Wiederherstellungscodes erstellt. Alle vorherigen Codes funktionieren nicht mehr.\n\n'
    + 'Bewahren Sie die Codes an einem Ort auf, den Sie auch ohne Ihr Telefon erreichen. Wenn Sie Ihren zweiten Faktor nicht verwenden können, meldet Sie ein Code einmalig an seiner Stelle an; Ihre übrigen Codes und zweiten Faktoren funktionieren weiter.',
  fr: () =>
    'Une nouvelle série de codes de récupération a été créée pour votre compte. L\'ancienne série ne fonctionne plus.\n\n'
    + 'Conservez les codes dans un endroit accessible même sans votre téléphone. Si vous ne pouvez pas utiliser votre second facteur, un code vous connecte une fois à sa place ; vos autres codes et seconds facteurs continuent de fonctionner.',
  es: () =>
    'Se creó un nuevo conjunto de códigos de recuperación para tu cuenta. El conjunto anterior dejó de funcionar.\n\n'
    + 'Guarda los códigos en un lugar al que puedas acceder sin tu teléfono. Cuando no puedas usar tu segundo factor, un código te permite iniciar sesión una vez en su lugar; tus demás códigos y segundos factores siguen funcionando.',
  it: () =>
    'È stato creato un nuovo set di codici di recupero per il tuo account. Il set precedente ha smesso di funzionare.\n\n'
    + 'Conserva i codici in un posto raggiungibile anche senza il telefono. Quando non puoi usare il secondo fattore, un codice ti fa accedere una volta al suo posto; gli altri codici e i secondi fattori continuano a funzionare.',
  nl: () =>
    'Er is een nieuwe set herstelcodes voor je account aangemaakt. Elke eerdere set werkt niet meer.\n\n'
    + 'Bewaar de codes op een plek die je ook zonder je telefoon kunt bereiken. Als je je tweede factor niet kunt gebruiken, log je met één code één keer in plaats daarvan in; je andere codes en tweede factoren blijven werken.',
  'pt-BR': () =>
    'Um novo conjunto de códigos de recuperação foi criado para sua conta. Qualquer conjunto anterior parou de funcionar.\n\n'
    + 'Guarde os códigos em um lugar acessível mesmo sem o seu celular. Quando não puder usar seu segundo fator, um código permite entrar uma vez no lugar dele; seus outros códigos e segundos fatores continuam funcionando.',
  ru: () =>
    'Для вашей учётной записи создан новый набор кодов восстановления. Все прежние коды перестали действовать.\n\n'
    + 'Храните коды там, где сможете найти их и без телефона. Если второй фактор недоступен, один код позволяет один раз войти вместо него; остальные коды и вторые факторы продолжают работать.',
  uk: () =>
    'Для вашого облікового запису створено новий набір кодів відновлення. Усі попередні коди більше не діють.\n\n'
    + 'Зберігайте коди там, де зможете знайти їх і без телефону. Якщо другий фактор недоступний, один код дає змогу один раз увійти замість нього; решта кодів і другі фактори продовжують працювати.',
  'zh-Hans': () =>
    '系统已为你的账户生成一组新的恢复码，此前的恢复码已全部失效。\n\n'
    + '请将这些恢复码保存在没有手机也能取用的地方。无法使用第二身份验证方式时，一个恢复码可代替它登录一次；其余恢复码和已注册的验证方式仍可继续使用。',
  ko: () =>
    '계정에 대한 새 복구 코드 세트가 생성되었습니다. 이전 코드 세트는 더 이상 작동하지 않습니다.\n\n'
    + '휴대폰 없이도 확인할 수 있는 곳에 코드를 보관하세요. 2단계 인증 수단을 사용할 수 없을 때 코드 하나로 그 대신 한 번 로그인할 수 있으며, 나머지 코드와 2단계 인증 수단은 계속 사용할 수 있습니다.',
})
export const recoveryUsedSubject = byLang<[]>({
  en: () => 'A recovery code was used on your account',
  ja: () => 'アカウントでリカバリーコードが使用されました',
  de: () => 'Für Ihr Konto wurde ein Wiederherstellungscode verwendet',
  fr: () => 'Un code de récupération a été utilisé sur votre compte',
  es: () => 'Se utilizó un código de recuperación en tu cuenta',
  it: () => 'È stato usato un codice di recupero sul tuo account',
  nl: () => 'Er is een herstelcode gebruikt op je account',
  'pt-BR': () => 'Um código de recuperação foi usado na sua conta',
  ru: () => 'В вашей учётной записи использован код восстановления',
  uk: () => 'У вашому обліковому записі використано код відновлення',
  'zh-Hans': () => '你的账户使用了一个恢复码',
  ko: () => '계정에서 복구 코드가 사용되었습니다',
})
export const recoveryUsedBody = byLang<[]>({
  en: () =>
    'A recovery code was used in place of your second factor to sign in to your account. That code no longer works, and a new code was issued in its place, shown once on the screen right after that sign-in. Your other codes and second factors are unchanged.\n\n'
    + 'If you are running low on codes, or a device that holds a second factor is lost, review your second factors and create a new set of codes in your account\'s security settings.',
  ja: () =>
    'お使いのアカウントに、2 要素認証の代わりにリカバリーコードを使ったサインインがありました。使ったコードは無効になり、代わりに新しいコードを 1 つ発行して、サインイン直後の画面に 1 度だけ表示しました。ほかのコードと登録済みの 2 要素認証はそのまま使えます。\n\n'
    + '残りのコードが少ない場合や、2 要素認証を登録した端末を紛失した場合は、アカウントのセキュリティ設定で 2 要素認証を見直し、リカバリーコードを再発行してください。',
  de: () =>
    'Anstelle Ihres zweiten Faktors wurde ein Wiederherstellungscode verwendet, um sich bei Ihrem Konto anzumelden. Dieser Code funktioniert nicht mehr, und an seiner Stelle wurde ein neuer Code ausgestellt, der direkt nach dieser Anmeldung einmalig auf dem Bildschirm angezeigt wurde. Ihre übrigen Codes und zweiten Faktoren bleiben unverändert.\n\n'
    + 'Wenn Ihnen nur noch wenige Codes bleiben oder ein Gerät mit einem zweiten Faktor verloren gegangen ist, prüfen Sie Ihre zweiten Faktoren und erstellen Sie in den Sicherheitseinstellungen Ihres Kontos einen neuen Satz Codes.',
  fr: () =>
    'Un code de récupération a été utilisé à la place de votre second facteur pour vous connecter à votre compte. Ce code ne fonctionne plus, et un nouveau code a été émis à sa place, affiché une seule fois à l\'écran juste après cette connexion. Vos autres codes et seconds facteurs sont inchangés.\n\n'
    + 'S\'il vous reste peu de codes, ou si un appareil portant un second facteur est perdu, vérifiez vos seconds facteurs et créez une nouvelle série de codes dans les paramètres de sécurité de votre compte.',
  es: () =>
    'Se usó un código de recuperación en lugar de tu segundo factor para iniciar sesión en tu cuenta. Ese código ya no funciona y se emitió un código nuevo en su lugar, que se mostró una sola vez en la pantalla justo después de ese inicio de sesión. Tus demás códigos y segundos factores no cambian.\n\n'
    + 'Si te quedan pocos códigos o perdiste un dispositivo con un segundo factor, revisa tus segundos factores y crea un nuevo conjunto de códigos en la configuración de seguridad de tu cuenta.',
  it: () =>
    'È stato usato un codice di recupero al posto del secondo fattore per accedere al tuo account. Quel codice non funziona più ed è stato emesso un nuovo codice al suo posto, mostrato una sola volta sullo schermo subito dopo quell\'accesso. Gli altri codici e i secondi fattori restano invariati.\n\n'
    + 'Se ti restano pochi codici o hai perso un dispositivo con un secondo fattore, controlla i tuoi secondi fattori e crea un nuovo set di codici nelle impostazioni di sicurezza dell\'account.',
  nl: () =>
    'Er is een herstelcode gebruikt in plaats van je tweede factor om in te loggen op je account. Die code werkt niet meer, en er is een nieuwe code voor in de plaats uitgegeven, die direct na die aanmelding één keer op het scherm is getoond. Je andere codes en tweede factoren zijn ongewijzigd.\n\n'
    + 'Heb je nog maar weinig codes, of ben je een apparaat met een tweede factor kwijt, controleer dan je tweede factoren en maak een nieuwe set codes aan in de beveiligingsinstellingen van je account.',
  'pt-BR': () =>
    'Um código de recuperação foi usado no lugar do seu segundo fator para entrar na sua conta. Esse código não funciona mais, e um novo código foi emitido no lugar dele, mostrado uma única vez na tela logo após esse acesso. Seus outros códigos e segundos fatores não mudaram.\n\n'
    + 'Se restarem poucos códigos ou você perdeu um dispositivo com um segundo fator, revise seus segundos fatores e crie um novo conjunto de códigos nas configurações de segurança da sua conta.',
  ru: () =>
    'Для входа в вашу учётную запись вместо второго фактора был использован код восстановления. Этот код больше не действует, а вместо него выдан новый код, который один раз был показан на экране сразу после этого входа. Остальные коды и вторые факторы не изменились.\n\n'
    + 'Если кодов осталось мало или устройство со вторым фактором потеряно, проверьте вторые факторы и создайте новый набор кодов в настройках безопасности учётной записи.',
  uk: () =>
    'Для входу у ваш обліковий запис замість другого фактора використано код відновлення. Цей код більше не діє, а замість нього видано новий код, який один раз було показано на екрані одразу після цього входу. Решта кодів і другі фактори не змінилися.\n\n'
    + 'Якщо кодів залишилося мало або пристрій із другим фактором втрачено, перевірте другі фактори та створіть новий набір кодів у налаштуваннях безпеки облікового запису.',
  'zh-Hans': () =>
    '有人使用恢复码代替第二身份验证方式登录了你的账户。该恢复码已失效，并已签发一个新的恢复码代替它，在那次登录后立即在屏幕上显示了一次。其余恢复码和已注册的验证方式保持不变。\n\n'
    + '如果剩余的恢复码不多，或丢失了注册验证方式的设备，请在账户的安全设置中检查第二身份验证方式并重新生成一组恢复码。',
  ko: () =>
    '2단계 인증 수단 대신 복구 코드를 사용하여 계정에 로그인했습니다. 사용한 코드는 더 이상 작동하지 않으며, 그 대신 새 코드가 하나 발급되어 해당 로그인 직후 화면에 한 번만 표시되었습니다. 나머지 코드와 2단계 인증 수단은 그대로입니다.\n\n'
    + '남은 코드가 적거나 2단계 인증 수단이 등록된 기기를 분실했다면, 계정의 보안 설정에서 2단계 인증 수단을 확인하고 새 복구 코드 세트를 생성하세요.',
})

// security-builder.ts: "your sign-in details changed" notices, plus shared lines for when, which
// browser, and what to do if it was not them. No links, codes or tokens. UI names quoted here match
// the web UI's labels in each language.
export const securityWhenLine = byLang<[when: string]>({
  en: (w) => `When: ${w}`,
  ja: (w) => `日時：${w}`,
  de: (w) => `Zeitpunkt: ${w}`,
  fr: (w) => `Date : ${w}`,
  es: (w) => `Cuándo: ${w}`,
  it: (w) => `Quando: ${w}`,
  nl: (w) => `Wanneer: ${w}`,
  'pt-BR': (w) => `Quando: ${w}`,
  ru: (w) => `Когда: ${w}`,
  uk: (w) => `Коли: ${w}`,
  'zh-Hans': (w) => `时间：${w}`,
  ko: (w) => `일시: ${w}`,
})
export const securityDeviceLine = byLang<[device: string]>({
  en: (d) => `Browser: ${d}`,
  ja: (d) => `ブラウザ：${d}`,
  de: (d) => `Verwendeter Browser: ${d}`,
  fr: (d) => `Navigateur : ${d}`,
  es: (d) => `Navegador: ${d}`,
  it: (d) => `Browser utilizzato: ${d}`,
  nl: (d) => `Gebruikte browser: ${d}`,
  'pt-BR': (d) => `Navegador: ${d}`,
  ru: (d) => `Браузер: ${d}`,
  uk: (d) => `Браузер: ${d}`,
  'zh-Hans': (d) => `浏览器：${d}`,
  ko: (d) => `브라우저: ${d}`,
})
export const securityChangeFooter = byLang<[]>({
  en: () => 'If this was not you, sign in and review your sign-in methods and sessions under Account settings → Security. If you cannot sign in, use “Forgot your password?” on the sign-in page.',
  ja: () => '心当たりがない場合は、サインインして［アカウント設定］→［セキュリティ］でサインイン方法とセッションを確認してください。サインインできない場合は、サインイン画面の「パスワードをお忘れですか」から再設定してください。',
  de: () => 'Wenn Sie das nicht waren, melden Sie sich an und prüfen Sie Ihre Anmeldemethoden und Sitzungen unter Kontoeinstellungen → Sicherheit. Wenn Sie sich nicht anmelden können, verwenden Sie „Passwort vergessen?“ auf der Anmeldeseite.',
  fr: () => "Si ce n'était pas vous, connectez-vous et vérifiez vos méthodes de connexion et vos sessions dans Paramètres du compte → Sécurité. Si vous ne pouvez pas vous connecter, utilisez « Mot de passe oublié ? » sur la page de connexion.",
  es: () => 'Si no fuiste tú, inicia sesión y revisa tus métodos de inicio de sesión y tus sesiones en Configuración de la cuenta → Seguridad. Si no puedes iniciar sesión, usa «¿Olvidó su contraseña?» en la página de inicio de sesión.',
  it: () => "Se non sei stato tu, accedi e controlla i metodi di accesso e le sessioni in Impostazioni account → Sicurezza. Se non riesci ad accedere, usa «Password dimenticata?» nella pagina di accesso.",
  nl: () => 'Als jij dit niet was, log dan in en controleer je inlogmethoden en sessies onder Accountinstellingen → Beveiliging. Kun je niet inloggen, gebruik dan „Wachtwoord vergeten?” op de inlogpagina.',
  'pt-BR': () => 'Se não foi você, entre na sua conta e revise seus métodos de login e suas sessões em Configurações da conta → Segurança. Se não conseguir entrar, use “Esqueceu a senha?” na página de login.',
  ru: () => 'Если это были не вы, войдите и проверьте способы входа и сеансы в разделе «Настройки учётной записи» → «Безопасность». Если войти не получается, нажмите «Забыли пароль?» на странице входа.',
  uk: () => 'Якщо це були не ви, увійдіть і перевірте способи входу та сеанси в розділі «Налаштування облікового запису» → «Безпека». Якщо увійти не вдається, натисніть «Забули пароль?» на сторінці входу.',
  'zh-Hans': () => '如果这不是你本人的操作，请登录并在“账户设置”→“安全”中检查你的登录方式和会话。如果无法登录，请在登录页面使用“忘记密码？”。',
  ko: () => '본인이 아니라면 로그인하여 [계정 설정] → [보안]에서 로그인 방법과 세션을 확인하세요. 로그인할 수 없다면 로그인 화면의 "비밀번호를 잊으셨나요?"를 사용하세요.',
})

// Contact for "this was not me" (NIST SP 800-63B-4 §4.6): SECURITY_CONTACT, or a workspace
// administrator when unset. No trailing period after the value, so auto-linkers do not include it.
export const securityContactLine = byLang<[contact: string | null]>({
  en: (c) => (c ? `To report it, contact: ${c}` : 'To report it, contact a workspace administrator.'),
  ja: (c) => (c ? `ご報告はこちらへ：${c}` : 'ワークスペースの管理者にご報告ください。'),
  de: (c) => (c ? `Melden Sie es hier: ${c}` : 'Melden Sie es einer Administratorin oder einem Administrator des Arbeitsbereichs.'),
  fr: (c) => (c ? `Pour le signaler, contactez : ${c}` : "Pour le signaler, contactez un administrateur de l'espace de travail."),
  es: (c) => (c ? `Para informar de ello, contacta con: ${c}` : 'Para informar de ello, contacta con un administrador del espacio de trabajo.'),
  it: (c) => (c ? `Per segnalarlo, contatta: ${c}` : "Per segnalarlo, contatta un amministratore dell'area di lavoro."),
  nl: (c) => (c ? `Meld het bij: ${c}` : 'Meld het bij een beheerder van de werkruimte.'),
  'pt-BR': (c) => (c ? `Para relatar, entre em contato: ${c}` : 'Para relatar, fale com um administrador do espaço de trabalho.'),
  ru: (c) => (c ? `Сообщить об этом: ${c}` : 'Сообщите об этом администратору рабочего пространства.'),
  uk: (c) => (c ? `Повідомити про це: ${c}` : 'Повідомте про це адміністратора робочого простору.'),
  'zh-Hans': (c) => (c ? `如需报告，请联系：${c}` : '如需报告，请联系工作区管理员。'),
  ko: (c) => (c ? `신고처: ${c}` : '워크스페이스 관리자에게 신고하세요.'),
})

export const passwordChangedSubject = byLang<[]>({
  en: () => 'Your password was changed',
  ja: () => 'パスワードが変更されました',
  de: () => 'Ihr Passwort wurde geändert',
  fr: () => 'Votre mot de passe a été modifié',
  es: () => 'Se cambió tu contraseña',
  it: () => 'La tua password è stata modificata',
  nl: () => 'Je wachtwoord is gewijzigd',
  'pt-BR': () => 'Sua senha foi alterada',
  ru: () => 'Ваш пароль изменён',
  uk: () => 'Ваш пароль змінено',
  'zh-Hans': () => '你的密码已更改',
  ko: () => '비밀번호가 변경되었습니다',
})
export const passwordChangedBody = byLang<[]>({
  en: () => 'The password for your account was changed. Every other session signed in to your account was signed out.',
  ja: () => 'アカウントのパスワードが変更されました。変更を行ったセッション以外は、すべてサインアウトしました。',
  de: () => 'Das Passwort Ihres Kontos wurde geändert. Alle anderen Sitzungen Ihres Kontos wurden abgemeldet.',
  fr: () => 'Le mot de passe de votre compte a été modifié. Toutes les autres sessions ouvertes sur votre compte ont été déconnectées.',
  es: () => 'Se cambió la contraseña de tu cuenta. Se cerraron todas las demás sesiones abiertas en tu cuenta.',
  it: () => 'La password del tuo account è stata modificata. Tutte le altre sessioni aperte sul tuo account sono state disconnesse.',
  nl: () => 'Het wachtwoord van je account is gewijzigd. Alle andere sessies van je account zijn afgemeld.',
  'pt-BR': () => 'A senha da sua conta foi alterada. Todas as outras sessões conectadas à sua conta foram encerradas.',
  ru: () => 'Пароль вашей учётной записи изменён. Все остальные сеансы вашей учётной записи завершены.',
  uk: () => 'Пароль вашого облікового запису змінено. Усі інші сеанси вашого облікового запису завершено.',
  'zh-Hans': () => '你的账户密码已更改。除进行此次更改的会话外，其他所有会话均已退出登录。',
  ko: () => '계정 비밀번호가 변경되었습니다. 변경한 세션을 제외한 다른 모든 세션은 로그아웃되었습니다.',
})
export const passwordResetSubject = byLang<[]>({
  en: () => 'Your password was reset',
  ja: () => 'パスワードが再設定されました',
  de: () => 'Ihr Passwort wurde zurückgesetzt',
  fr: () => 'Votre mot de passe a été réinitialisé',
  es: () => 'Se restableció tu contraseña',
  it: () => 'La tua password è stata reimpostata',
  nl: () => 'Je wachtwoord is opnieuw ingesteld',
  'pt-BR': () => 'Sua senha foi redefinida',
  ru: () => 'Ваш пароль сброшен',
  uk: () => 'Ваш пароль скинуто',
  'zh-Hans': () => '你的密码已重置',
  ko: () => '비밀번호가 재설정되었습니다',
})
export const passwordResetBody = byLang<[]>({
  en: () => 'The password for your account was reset with a password reset link. Every session signed in to your account was signed out.',
  ja: () => 'パスワード再設定用のリンクを使って、アカウントのパスワードが再設定されました。安全のため、このアカウントのすべてのセッションからサインアウトしました。',
  de: () => 'Das Passwort Ihres Kontos wurde über einen Link zum Zurücksetzen des Passworts zurückgesetzt. Alle Sitzungen Ihres Kontos wurden abgemeldet.',
  fr: () => 'Le mot de passe de votre compte a été réinitialisé à l’aide d’un lien de réinitialisation. Toutes les sessions ouvertes sur votre compte ont été déconnectées.',
  es: () => 'Se restableció la contraseña de tu cuenta con un enlace de restablecimiento. Se cerraron todas las sesiones abiertas en tu cuenta.',
  it: () => 'La password del tuo account è stata reimpostata tramite un link di reimpostazione. Tutte le sessioni aperte sul tuo account sono state disconnesse.',
  nl: () => 'Het wachtwoord van je account is opnieuw ingesteld via een herstellink. Alle sessies van je account zijn afgemeld.',
  'pt-BR': () => 'A senha da sua conta foi redefinida por um link de redefinição. Todas as sessões conectadas à sua conta foram encerradas.',
  ru: () => 'Пароль вашей учётной записи сброшен по ссылке для сброса пароля. Все сеансы вашей учётной записи завершены.',
  uk: () => 'Пароль вашого облікового запису скинуто за посиланням для скидання пароля. Усі сеанси вашого облікового запису завершено.',
  'zh-Hans': () => '你的账户密码已通过密码重置链接重置。你账户的所有会话均已退出登录。',
  ko: () => '비밀번호 재설정 링크로 계정 비밀번호가 재설정되었습니다. 계정의 모든 세션이 로그아웃되었습니다.',
})
export const passwordRemovedByAdminSubject = byLang<[]>({
  en: () => 'An administrator removed password sign-in from your account',
  ja: () => '管理者がパスワードでのサインインを削除しました',
  de: () => 'Ein Administrator hat die Passwort-Anmeldung für Ihr Konto entfernt',
  fr: () => 'Un administrateur a supprimé la connexion par mot de passe de votre compte',
  es: () => 'Un administrador eliminó el inicio de sesión con contraseña de tu cuenta',
  it: () => "Un amministratore ha rimosso l'accesso con password dal tuo account",
  nl: () => 'Een beheerder heeft inloggen met wachtwoord van je account verwijderd',
  'pt-BR': () => 'Um administrador removeu o login com senha da sua conta',
  ru: () => 'Администратор отключил вход по паролю для вашей учётной записи',
  uk: () => 'Адміністратор вимкнув вхід за паролем для вашого облікового запису',
  'zh-Hans': () => '管理员已移除你账户的密码登录',
  ko: () => '관리자가 계정의 비밀번호 로그인을 삭제했습니다',
})
export const passwordRemovedByAdminBody = byLang<[]>({
  en: () => 'A workspace administrator removed password sign-in from your account, together with the two-factor authentication methods that protected it. Every session signed in to your account was signed out. Sign in another way, or ask an administrator to set up a password again.',
  ja: () => 'ワークスペースの管理者が、このアカウントのパスワードでのサインインを、2 要素認証の設定とあわせて削除しました。安全のため、このアカウントのすべてのセッションからサインアウトしました。別の方法でサインインするか、管理者にパスワードの再設定を依頼してください。',
  de: () => 'Eine Administratorin oder ein Administrator des Arbeitsbereichs hat die Passwort-Anmeldung Ihres Kontos zusammen mit der Zwei-Faktor-Authentifizierung, die sie geschützt hat, entfernt. Alle Sitzungen Ihres Kontos wurden abgemeldet. Melden Sie sich auf andere Weise an, oder bitten Sie eine Administratorin oder einen Administrator, erneut ein Passwort einzurichten.',
  fr: () => "Un administrateur de l'espace de travail a supprimé la connexion par mot de passe de votre compte, ainsi que l'authentification à deux facteurs qui la protégeait. Toutes les sessions ouvertes sur votre compte ont été déconnectées. Connectez-vous autrement, ou demandez à un administrateur de configurer à nouveau un mot de passe.",
  es: () => 'Un administrador del espacio de trabajo eliminó el inicio de sesión con contraseña de tu cuenta, junto con la autenticación de dos factores que lo protegía. Se cerraron todas las sesiones abiertas en tu cuenta. Inicia sesión de otra forma o pide a un administrador que vuelva a configurar una contraseña.',
  it: () => "Un amministratore dell'area di lavoro ha rimosso l'accesso con password dal tuo account, insieme all'autenticazione a due fattori che lo proteggeva. Tutte le sessioni aperte sul tuo account sono state disconnesse. Accedi in un altro modo oppure chiedi a un amministratore di configurare di nuovo una password.",
  nl: () => 'Een beheerder van de werkruimte heeft inloggen met wachtwoord van je account verwijderd, samen met de tweefactorauthenticatie die het beveiligde. Alle sessies van je account zijn afgemeld. Log op een andere manier in of vraag een beheerder om opnieuw een wachtwoord in te stellen.',
  'pt-BR': () => 'Um administrador do espaço de trabalho removeu o login com senha da sua conta, junto com a autenticação de dois fatores que o protegia. Todas as sessões conectadas à sua conta foram encerradas. Entre de outra forma ou peça a um administrador para configurar uma senha novamente.',
  ru: () => 'Администратор рабочего пространства отключил вход по паролю для вашей учётной записи вместе с двухфакторной аутентификацией, которая его защищала. Все сеансы вашей учётной записи завершены. Войдите другим способом или попросите администратора снова настроить пароль.',
  uk: () => 'Адміністратор робочого простору вимкнув вхід за паролем для вашого облікового запису разом із двофакторною автентифікацією, яка його захищала. Усі сеанси вашого облікового запису завершено. Увійдіть іншим способом або попросіть адміністратора знову налаштувати пароль.',
  'zh-Hans': () => '工作区管理员已移除你账户的密码登录，以及保护它的双重身份验证。你账户的所有会话均已退出登录。请使用其他方式登录，或请管理员重新设置密码。',
  ko: () => '워크스페이스 관리자가 계정의 비밀번호 로그인을, 이를 보호하던 이중 인증과 함께 삭제했습니다. 계정의 모든 세션이 로그아웃되었습니다. 다른 방법으로 로그인하거나 관리자에게 비밀번호를 다시 설정해 달라고 요청하세요.',
})

export const factorAddedSubject = byLang<[]>({
  en: () => 'Two-factor authentication was added to your account',
  ja: () => 'アカウントに 2 要素認証が追加されました',
  de: () => 'Ihrem Konto wurde eine Zwei-Faktor-Authentifizierung hinzugefügt',
  fr: () => 'Une authentification à deux facteurs a été ajoutée à votre compte',
  es: () => 'Se añadió autenticación de dos factores a tu cuenta',
  it: () => "È stata aggiunta un'autenticazione a due fattori al tuo account",
  nl: () => 'Er is tweefactorauthenticatie aan je account toegevoegd',
  'pt-BR': () => 'Uma autenticação de dois fatores foi adicionada à sua conta',
  ru: () => 'К вашей учётной записи добавлена двухфакторная аутентификация',
  uk: () => 'До вашого облікового запису додано двофакторну автентифікацію',
  'zh-Hans': () => '你的账户已添加双重身份验证',
  ko: () => '계정에 이중 인증이 추가되었습니다',
})
export const factorAddedBody = byLang<[]>({
  en: () => 'A two-factor authentication method (an authenticator app or a passkey) was added to your account. It can now be used to sign in.',
  ja: () => 'アカウントに 2 要素認証の方法（認証アプリまたはパスキー）が追加されました。今後のサインインに使えます。',
  de: () => 'Ihrem Konto wurde eine Methode der Zwei-Faktor-Authentifizierung (eine Authentifizierungs-App oder ein Passkey) hinzugefügt. Sie kann ab sofort zur Anmeldung verwendet werden.',
  fr: () => 'Une méthode d’authentification à deux facteurs (une application d’authentification ou une clé d’accès) a été ajoutée à votre compte. Elle peut désormais servir à vous connecter.',
  es: () => 'Se añadió un método de autenticación de dos factores (una aplicación de autenticación o una llave de acceso) a tu cuenta. Ya puede usarse para iniciar sesión.',
  it: () => 'Al tuo account è stato aggiunto un metodo di autenticazione a due fattori (un’app di autenticazione o una passkey). Da ora può essere usato per accedere.',
  nl: () => 'Er is een methode voor tweefactorauthenticatie (een authenticator-app of een passkey) aan je account toegevoegd. Die kan nu worden gebruikt om in te loggen.',
  'pt-BR': () => 'Um método de autenticação de dois fatores (um app autenticador ou uma chave de acesso) foi adicionado à sua conta. Ele já pode ser usado para entrar.',
  ru: () => 'К вашей учётной записи добавлен способ двухфакторной аутентификации (приложение-аутентификатор или ключ доступа). Теперь его можно использовать для входа.',
  uk: () => 'До вашого облікового запису додано спосіб двофакторної автентифікації (застосунок-автентифікатор або ключ доступу). Тепер його можна використовувати для входу.',
  'zh-Hans': () => '你的账户已添加一种双重身份验证方式（身份验证器应用或通行密钥），现在可用于登录。',
  ko: () => '계정에 이중 인증 방법(인증 앱 또는 패스키)이 추가되었습니다. 이제 로그인에 사용할 수 있습니다.',
})
export const factorRemovedSubject = byLang<[]>({
  en: () => 'Two-factor authentication was removed from your account',
  ja: () => 'アカウントから 2 要素認証が削除されました',
  de: () => 'Eine Zwei-Faktor-Authentifizierung wurde aus Ihrem Konto entfernt',
  fr: () => 'Une authentification à deux facteurs a été supprimée de votre compte',
  es: () => 'Se eliminó una autenticación de dos factores de tu cuenta',
  it: () => "Un'autenticazione a due fattori è stata rimossa dal tuo account",
  nl: () => 'Er is tweefactorauthenticatie van je account verwijderd',
  'pt-BR': () => 'Uma autenticação de dois fatores foi removida da sua conta',
  ru: () => 'Из вашей учётной записи удалена двухфакторная аутентификация',
  uk: () => 'З вашого облікового запису видалено двофакторну автентифікацію',
  'zh-Hans': () => '你的账户已移除一种双重身份验证',
  ko: () => '계정에서 이중 인증이 삭제되었습니다',
})
export const factorRemovedBody = byLang<[]>({
  en: () => 'A two-factor authentication method (an authenticator app or a passkey) was removed from your account. It can no longer be used to sign in.',
  ja: () => 'アカウントから 2 要素認証の方法（認証アプリまたはパスキー）が削除されました。今後のサインインには使えません。',
  de: () => 'Eine Methode der Zwei-Faktor-Authentifizierung (eine Authentifizierungs-App oder ein Passkey) wurde aus Ihrem Konto entfernt. Sie kann nicht mehr zur Anmeldung verwendet werden.',
  fr: () => 'Une méthode d’authentification à deux facteurs (une application d’authentification ou une clé d’accès) a été supprimée de votre compte. Elle ne peut plus servir à vous connecter.',
  es: () => 'Se eliminó un método de autenticación de dos factores (una aplicación de autenticación o una llave de acceso) de tu cuenta. Ya no puede usarse para iniciar sesión.',
  it: () => 'Un metodo di autenticazione a due fattori (un’app di autenticazione o una passkey) è stato rimosso dal tuo account. Non può più essere usato per accedere.',
  nl: () => 'Er is een methode voor tweefactorauthenticatie (een authenticator-app of een passkey) van je account verwijderd. Die kan niet meer worden gebruikt om in te loggen.',
  'pt-BR': () => 'Um método de autenticação de dois fatores (um app autenticador ou uma chave de acesso) foi removido da sua conta. Ele não pode mais ser usado para entrar.',
  ru: () => 'Из вашей учётной записи удалён способ двухфакторной аутентификации (приложение-аутентификатор или ключ доступа). Его больше нельзя использовать для входа.',
  uk: () => 'З вашого облікового запису видалено спосіб двофакторної автентифікації (застосунок-автентифікатор або ключ доступу). Його більше не можна використовувати для входу.',
  'zh-Hans': () => '你的账户已移除一种双重身份验证方式（身份验证器应用或通行密钥），它已不能再用于登录。',
  ko: () => '계정에서 이중 인증 방법(인증 앱 또는 패스키)이 삭제되었습니다. 더 이상 로그인에 사용할 수 없습니다.',
})
export const factorRemovedByAdminSubject = byLang<[]>({
  en: () => 'An administrator reset two-factor authentication on your account',
  ja: () => '管理者がアカウントの 2 要素認証をリセットしました',
  de: () => 'Ein Administrator hat die Zwei-Faktor-Authentifizierung Ihres Kontos zurückgesetzt',
  fr: () => "Un administrateur a réinitialisé l'authentification à deux facteurs de votre compte",
  es: () => 'Un administrador restableció la autenticación de dos factores de tu cuenta',
  it: () => "Un amministratore ha reimpostato l'autenticazione a due fattori del tuo account",
  nl: () => 'Een beheerder heeft de tweefactorauthenticatie van je account opnieuw ingesteld',
  'pt-BR': () => 'Um administrador redefiniu a autenticação de dois fatores da sua conta',
  ru: () => 'Администратор сбросил двухфакторную аутентификацию вашей учётной записи',
  uk: () => 'Адміністратор скинув двофакторну автентифікацію вашого облікового запису',
  'zh-Hans': () => '管理员已重置你账户的双重身份验证',
  ko: () => '관리자가 계정의 이중 인증을 초기화했습니다',
})
export const factorRemovedByAdminBody = byLang<[]>({
  en: () => 'A workspace administrator removed every two-factor authentication method from your account, and any unused recovery codes no longer work. Every session signed in to your account was signed out. You can set up two-factor authentication again under Account settings → Security.',
  ja: () => 'ワークスペースの管理者が、アカウントの 2 要素認証の方法をすべて削除しました。未使用のリカバリーコードも無効になりました。安全のため、このアカウントのすべてのセッションからサインアウトしました。2 要素認証は［アカウント設定］→［セキュリティ］から設定し直せます。',
  de: () => 'Eine Administratorin oder ein Administrator des Arbeitsbereichs hat alle Methoden der Zwei-Faktor-Authentifizierung aus Ihrem Konto entfernt; nicht verwendete Wiederherstellungscodes funktionieren nicht mehr. Alle Sitzungen Ihres Kontos wurden abgemeldet. Unter Kontoeinstellungen → Sicherheit können Sie die Zwei-Faktor-Authentifizierung erneut einrichten.',
  fr: () => "Un administrateur de l'espace de travail a supprimé toutes les méthodes d'authentification à deux facteurs de votre compte, et les codes de récupération non utilisés ne fonctionnent plus. Toutes les sessions ouvertes sur votre compte ont été déconnectées. Vous pouvez configurer de nouveau l'authentification à deux facteurs dans Paramètres du compte → Sécurité.",
  es: () => 'Un administrador del espacio de trabajo eliminó todos los métodos de autenticación de dos factores de tu cuenta, y los códigos de recuperación sin usar ya no funcionan. Se cerraron todas las sesiones abiertas en tu cuenta. Puedes volver a configurar la autenticación de dos factores en Configuración de la cuenta → Seguridad.',
  it: () => "Un amministratore dell'area di lavoro ha rimosso tutti i metodi di autenticazione a due fattori dal tuo account e i codici di recupero non utilizzati non funzionano più. Tutte le sessioni aperte sul tuo account sono state disconnesse. Puoi configurare di nuovo l'autenticazione a due fattori in Impostazioni account → Sicurezza.",
  nl: () => 'Een beheerder van de werkruimte heeft alle methoden voor tweefactorauthenticatie van je account verwijderd, en ongebruikte herstelcodes werken niet meer. Alle sessies van je account zijn afgemeld. Je kunt tweefactorauthenticatie opnieuw instellen onder Accountinstellingen → Beveiliging.',
  'pt-BR': () => 'Um administrador do espaço de trabalho removeu todos os métodos de autenticação de dois fatores da sua conta, e os códigos de recuperação não usados deixaram de funcionar. Todas as sessões conectadas à sua conta foram encerradas. Você pode configurar a autenticação de dois fatores novamente em Configurações da conta → Segurança.',
  ru: () => 'Администратор рабочего пространства удалил все способы двухфакторной аутентификации из вашей учётной записи, а неиспользованные коды восстановления больше не действуют. Все сеансы вашей учётной записи завершены. Настроить двухфакторную аутентификацию заново можно в разделе «Настройки учётной записи» → «Безопасность».',
  uk: () => 'Адміністратор робочого простору видалив усі способи двофакторної автентифікації з вашого облікового запису, а невикористані коди відновлення більше не діють. Усі сеанси вашого облікового запису завершено. Налаштувати двофакторну автентифікацію знову можна в розділі «Налаштування облікового запису» → «Безпека».',
  'zh-Hans': () => '工作区管理员已移除你账户的所有双重身份验证方式，未使用的恢复代码也已失效。你账户的所有会话均已退出登录。你可以在“账户设置”→“安全”中重新设置双重身份验证。',
  ko: () => '워크스페이스 관리자가 계정의 이중 인증 방법을 모두 삭제했으며, 사용하지 않은 복구 코드도 더 이상 사용할 수 없습니다. 계정의 모든 세션이 로그아웃되었습니다. 이중 인증은 [계정 설정] → [보안]에서 다시 설정할 수 있습니다.',
})

export const emailChangedSubject = byLang<[]>({
  en: () => 'The email address on your account was changed',
  ja: () => 'アカウントのメールアドレスが変更されました',
  de: () => 'Die E-Mail-Adresse Ihres Kontos wurde geändert',
  fr: () => "L'adresse e-mail de votre compte a été modifiée",
  es: () => 'Se cambió la dirección de correo de tu cuenta',
  it: () => "L'indirizzo email del tuo account è stato modificato",
  nl: () => 'Het e-mailadres van je account is gewijzigd',
  'pt-BR': () => 'O endereço de e-mail da sua conta foi alterado',
  ru: () => 'Адрес электронной почты вашей учётной записи изменён',
  uk: () => 'Адресу електронної пошти вашого облікового запису змінено',
  'zh-Hans': () => '你账户的电子邮件地址已更改',
  ko: () => '계정의 이메일 주소가 변경되었습니다',
})
export const emailChangedBody = byLang<[]>({
  en: () => 'The email address on your account was changed to a different address. This message was sent to the previous address, so that you hear about the change even if it was not you.',
  ja: () => 'アカウントのメールアドレスが別のアドレスに変更されました。ご自身で変更していない場合にも気付けるよう、このメールは変更前のアドレスに送っています。',
  de: () => 'Die E-Mail-Adresse Ihres Kontos wurde in eine andere Adresse geändert. Diese Nachricht wurde an die bisherige Adresse gesendet, damit Sie von der Änderung erfahren, auch wenn Sie sie nicht selbst vorgenommen haben.',
  fr: () => "L'adresse e-mail de votre compte a été remplacée par une autre adresse. Ce message a été envoyé à l'adresse précédente, afin que vous soyez informé du changement même si vous n'en êtes pas l'auteur.",
  es: () => 'La dirección de correo de tu cuenta se cambió por otra dirección. Este mensaje se envió a la dirección anterior para que te enteres del cambio aunque no lo hayas hecho tú.',
  it: () => "L'indirizzo email del tuo account è stato sostituito con un altro indirizzo. Questo messaggio è stato inviato all'indirizzo precedente, così sei informato della modifica anche se non l'hai fatta tu.",
  nl: () => 'Het e-mailadres van je account is gewijzigd in een ander adres. Dit bericht is naar het vorige adres gestuurd, zodat je van de wijziging hoort, ook als jij het niet was.',
  'pt-BR': () => 'O endereço de e-mail da sua conta foi alterado para outro endereço. Esta mensagem foi enviada ao endereço anterior para que você saiba da alteração mesmo que não tenha sido você.',
  ru: () => 'Адрес электронной почты вашей учётной записи заменён другим адресом. Это письмо отправлено на прежний адрес, чтобы вы узнали об изменении, даже если его сделали не вы.',
  uk: () => 'Адресу електронної пошти вашого облікового запису замінено іншою адресою. Цей лист надіслано на попередню адресу, щоб ви дізналися про зміну, навіть якщо її зробили не ви.',
  'zh-Hans': () => '你账户的电子邮件地址已更改为另一个地址。此邮件发送到更改前的地址，以便在并非你本人操作时你也能得知此次更改。',
  ko: () => '계정의 이메일 주소가 다른 주소로 변경되었습니다. 본인이 변경하지 않은 경우에도 알 수 있도록 이 메일은 변경 전 주소로 보내드립니다.',
})

export const otherSessionsSignedOutSubject = byLang<[]>({
  en: () => 'Your other sessions were signed out',
  ja: () => 'ほかのセッションからサインアウトしました',
  de: () => 'Ihre anderen Sitzungen wurden abgemeldet',
  fr: () => 'Vos autres sessions ont été déconnectées',
  es: () => 'Se cerraron tus otras sesiones',
  it: () => 'Le tue altre sessioni sono state disconnesse',
  nl: () => 'Je andere sessies zijn afgemeld',
  'pt-BR': () => 'Suas outras sessões foram encerradas',
  ru: () => 'Ваши остальные сеансы завершены',
  uk: () => 'Ваші інші сеанси завершено',
  'zh-Hans': () => '你的其他会话已退出登录',
  ko: () => '다른 세션이 로그아웃되었습니다',
})
export const otherSessionsSignedOutBody = byLang<[]>({
  en: () => 'Every session signed in to your account, except the one that made this change, was signed out.',
  ja: () => 'この操作を行ったセッションを除き、アカウントのすべてのセッションからサインアウトしました。',
  de: () => 'Alle Sitzungen Ihres Kontos außer derjenigen, in der diese Änderung vorgenommen wurde, wurden abgemeldet.',
  fr: () => 'Toutes les sessions ouvertes sur votre compte, sauf celle qui a effectué cette modification, ont été déconnectées.',
  es: () => 'Se cerraron todas las sesiones abiertas en tu cuenta, excepto la que hizo este cambio.',
  it: () => 'Tutte le sessioni aperte sul tuo account, tranne quella che ha effettuato questa modifica, sono state disconnesse.',
  nl: () => 'Alle sessies van je account, behalve de sessie die deze wijziging heeft gedaan, zijn afgemeld.',
  'pt-BR': () => 'Todas as sessões conectadas à sua conta, exceto a que fez esta alteração, foram encerradas.',
  ru: () => 'Все сеансы вашей учётной записи, кроме того, в котором было сделано это изменение, завершены.',
  uk: () => 'Усі сеанси вашого облікового запису, крім того, у якому зроблено цю зміну, завершено.',
  'zh-Hans': () => '除进行此次操作的会话外，你账户的所有会话均已退出登录。',
  ko: () => '이 작업을 한 세션을 제외하고 계정에 로그인되어 있던 모든 세션이 로그아웃되었습니다.',
})

export const appDisconnectedSubject = byLang<[]>({
  en: () => 'An app was disconnected from your account',
  ja: () => 'アプリとの接続を解除しました',
  de: () => 'Eine App wurde von Ihrem Konto getrennt',
  fr: () => 'Une application a été déconnectée de votre compte',
  es: () => 'Se desconectó una aplicación de tu cuenta',
  it: () => "Un'app è stata scollegata dal tuo account",
  nl: () => 'Er is een app losgekoppeld van je account',
  'pt-BR': () => 'Um aplicativo foi desconectado da sua conta',
  ru: () => 'Приложение отключено от вашей учётной записи',
  uk: () => 'Застосунок відключено від вашого облікового запису',
  'zh-Hans': () => '已断开一个应用与你账户的连接',
  ko: () => '계정에서 앱 연결이 해제되었습니다',
})
export const appDisconnectedBody = byLang<[]>({
  en: () => 'An app that could use this workspace as you was disconnected in your account settings. It no longer has access.',
  ja: () => 'アカウント設定で、あなたに代わってこのワークスペースを使えるアプリの接続が解除されました。このアプリはもうアクセスできません。',
  de: () => 'Eine App, die diesen Arbeitsbereich in Ihrem Namen nutzen konnte, wurde in Ihren Kontoeinstellungen getrennt. Sie hat keinen Zugriff mehr.',
  fr: () => "Une application qui pouvait utiliser cet espace de travail en votre nom a été déconnectée depuis les paramètres de votre compte. Elle n'y a plus accès.",
  es: () => 'Una aplicación que podía usar este espacio de trabajo en tu nombre se desconectó desde la configuración de tu cuenta. Ya no tiene acceso.',
  it: () => "Un'app che poteva usare quest'area di lavoro a tuo nome è stata scollegata dalle impostazioni del tuo account. Non ha più accesso.",
  nl: () => 'Een app die deze werkruimte namens jou kon gebruiken, is losgekoppeld in je accountinstellingen. De app heeft geen toegang meer.',
  'pt-BR': () => 'Um aplicativo que podia usar este espaço de trabalho em seu nome foi desconectado nas configurações da sua conta. Ele não tem mais acesso.',
  ru: () => 'Приложение, которое могло работать с этим рабочим пространством от вашего имени, отключено в настройках учётной записи. Доступа у него больше нет.',
  uk: () => 'Застосунок, який міг працювати з цим робочим простором від вашого імені, відключено в налаштуваннях облікового запису. Доступу він більше не має.',
  'zh-Hans': () => '一个可以代表你使用此工作区的应用已在账户设置中断开连接。它已无法再访问。',
  ko: () => '회원님을 대신해 이 워크스페이스를 사용할 수 있던 앱의 연결이 계정 설정에서 해제되었습니다. 이 앱은 더 이상 접근할 수 없습니다.',
})

export const identityLinkedSubject = byLang<[]>({
  en: () => 'A new sign-in method was linked to your account',
  ja: () => 'アカウントに新しいサインイン方法がリンクされました',
  de: () => 'Mit Ihrem Konto wurde eine neue Anmeldemethode verknüpft',
  fr: () => 'Une nouvelle méthode de connexion a été liée à votre compte',
  es: () => 'Se vinculó un nuevo método de inicio de sesión a tu cuenta',
  it: () => 'Un nuovo metodo di accesso è stato collegato al tuo account',
  nl: () => 'Er is een nieuwe inlogmethode aan je account gekoppeld',
  'pt-BR': () => 'Um novo método de login foi vinculado à sua conta',
  ru: () => 'К вашей учётной записи привязан новый способ входа',
  uk: () => "До вашого облікового запису прив'язано новий спосіб входу",
  'zh-Hans': () => '你的账户已关联新的登录方式',
  ko: () => '계정에 새 로그인 방법이 연결되었습니다',
})
export const identityLinkedBody = byLang<[]>({
  en: () => 'A sign-in method from an identity provider was linked to your account. It can now be used to sign in.',
  ja: () => 'ID プロバイダーのサインイン方法がアカウントにリンクされました。今後のサインインに使えます。',
  de: () => 'Eine Anmeldemethode eines Identitätsanbieters wurde mit Ihrem Konto verknüpft. Sie kann ab sofort zur Anmeldung verwendet werden.',
  fr: () => 'Une méthode de connexion d’un fournisseur d’identité a été liée à votre compte. Elle peut désormais servir à vous connecter.',
  es: () => 'Se vinculó a tu cuenta un método de inicio de sesión de un proveedor de identidad. Ya puede usarse para iniciar sesión.',
  it: () => 'Un metodo di accesso di un provider di identità è stato collegato al tuo account. Da ora può essere usato per accedere.',
  nl: () => 'Er is een inlogmethode van een identiteitsprovider aan je account gekoppeld. Die kan nu worden gebruikt om in te loggen.',
  'pt-BR': () => 'Um método de login de um provedor de identidade foi vinculado à sua conta. Ele já pode ser usado para entrar.',
  ru: () => 'К вашей учётной записи привязан способ входа через поставщика удостоверений. Теперь его можно использовать для входа.',
  uk: () => "До вашого облікового запису прив'язано спосіб входу через постачальника ідентифікації. Тепер його можна використовувати для входу.",
  'zh-Hans': () => '一种来自身份提供商的登录方式已关联到你的账户，现在可用于登录。',
  ko: () => 'ID 공급자의 로그인 방법이 계정에 연결되었습니다. 이제 로그인에 사용할 수 있습니다.',
})
export const identityUnlinkedSubject = byLang<[]>({
  en: () => 'A sign-in method was unlinked from your account',
  ja: () => 'アカウントからサインイン方法のリンクが解除されました',
  de: () => 'Eine Anmeldemethode wurde von Ihrem Konto getrennt',
  fr: () => 'Une méthode de connexion a été dissociée de votre compte',
  es: () => 'Se desvinculó un método de inicio de sesión de tu cuenta',
  it: () => 'Un metodo di accesso è stato scollegato dal tuo account',
  nl: () => 'Er is een inlogmethode van je account ontkoppeld',
  'pt-BR': () => 'Um método de login foi desvinculado da sua conta',
  ru: () => 'От вашей учётной записи отвязан способ входа',
  uk: () => "Від вашого облікового запису від'єднано спосіб входу",
  'zh-Hans': () => '你的账户已取消关联一种登录方式',
  ko: () => '계정에서 로그인 방법 연결이 해제되었습니다',
})
export const identityUnlinkedBody = byLang<[]>({
  en: () => 'A sign-in method from an identity provider was unlinked from your account. It can no longer be used to sign in.',
  ja: () => 'ID プロバイダーのサインイン方法とアカウントのリンクが解除されました。今後のサインインには使えません。',
  de: () => 'Eine Anmeldemethode eines Identitätsanbieters wurde von Ihrem Konto getrennt. Sie kann nicht mehr zur Anmeldung verwendet werden.',
  fr: () => 'Une méthode de connexion d’un fournisseur d’identité a été dissociée de votre compte. Elle ne peut plus servir à vous connecter.',
  es: () => 'Se desvinculó de tu cuenta un método de inicio de sesión de un proveedor de identidad. Ya no puede usarse para iniciar sesión.',
  it: () => 'Un metodo di accesso di un provider di identità è stato scollegato dal tuo account. Non può più essere usato per accedere.',
  nl: () => 'Er is een inlogmethode van een identiteitsprovider van je account ontkoppeld. Die kan niet meer worden gebruikt om in te loggen.',
  'pt-BR': () => 'Um método de login de um provedor de identidade foi desvinculado da sua conta. Ele não pode mais ser usado para entrar.',
  ru: () => 'От вашей учётной записи отвязан способ входа через поставщика удостоверений. Его больше нельзя использовать для входа.',
  uk: () => "Від вашого облікового запису від'єднано спосіб входу через постачальника ідентифікації. Його більше не можна використовувати для входу.",
  'zh-Hans': () => '一种来自身份提供商的登录方式已与你的账户取消关联，它已不能再用于登录。',
  ko: () => 'ID 공급자의 로그인 방법과 계정의 연결이 해제되었습니다. 더 이상 로그인에 사용할 수 없습니다.',
})
export const identityUnlinkedByAdminSubject = byLang<[]>({
  en: () => 'An administrator unlinked a sign-in method from your account',
  ja: () => '管理者がアカウントのサインイン方法のリンクを解除しました',
  de: () => 'Ein Administrator hat eine Anmeldemethode von Ihrem Konto getrennt',
  fr: () => 'Un administrateur a dissocié une méthode de connexion de votre compte',
  es: () => 'Un administrador desvinculó un método de inicio de sesión de tu cuenta',
  it: () => 'Un amministratore ha scollegato un metodo di accesso dal tuo account',
  nl: () => 'Een beheerder heeft een inlogmethode van je account ontkoppeld',
  'pt-BR': () => 'Um administrador desvinculou um método de login da sua conta',
  ru: () => 'Администратор отвязал способ входа от вашей учётной записи',
  uk: () => "Адміністратор від'єднав спосіб входу від вашого облікового запису",
  'zh-Hans': () => '管理员已为你的账户取消关联一种登录方式',
  ko: () => '관리자가 계정의 로그인 방법 연결을 해제했습니다',
})
export const identityUnlinkedByAdminBody = byLang<[]>({
  en: () => 'A workspace administrator unlinked a sign-in method from an identity provider from your account. It can no longer be used to sign in. Every session signed in to your account was signed out.',
  ja: () => 'ワークスペースの管理者が、ID プロバイダーのサインイン方法とアカウントのリンクを解除しました。今後のサインインには使えません。安全のため、このアカウントのすべてのセッションからサインアウトしました。',
  de: () => 'Eine Administratorin oder ein Administrator des Arbeitsbereichs hat eine Anmeldemethode eines Identitätsanbieters von Ihrem Konto getrennt. Sie kann nicht mehr zur Anmeldung verwendet werden. Alle Sitzungen Ihres Kontos wurden abgemeldet.',
  fr: () => "Un administrateur de l'espace de travail a dissocié de votre compte une méthode de connexion d'un fournisseur d'identité. Elle ne peut plus servir à vous connecter. Toutes les sessions ouvertes sur votre compte ont été déconnectées.",
  es: () => 'Un administrador del espacio de trabajo desvinculó de tu cuenta un método de inicio de sesión de un proveedor de identidad. Ya no puede usarse para iniciar sesión. Se cerraron todas las sesiones abiertas en tu cuenta.',
  it: () => "Un amministratore dell'area di lavoro ha scollegato dal tuo account un metodo di accesso di un provider di identità. Non può più essere usato per accedere. Tutte le sessioni aperte sul tuo account sono state disconnesse.",
  nl: () => 'Een beheerder van de werkruimte heeft een inlogmethode van een identiteitsprovider van je account ontkoppeld. Die kan niet meer worden gebruikt om in te loggen. Alle sessies van je account zijn afgemeld.',
  'pt-BR': () => 'Um administrador do espaço de trabalho desvinculou da sua conta um método de login de um provedor de identidade. Ele não pode mais ser usado para entrar. Todas as sessões conectadas à sua conta foram encerradas.',
  ru: () => 'Администратор рабочего пространства отвязал от вашей учётной записи способ входа через поставщика удостоверений. Его больше нельзя использовать для входа. Все сеансы вашей учётной записи завершены.',
  uk: () => "Адміністратор робочого простору від'єднав від вашого облікового запису спосіб входу через постачальника ідентифікації. Його більше не можна використовувати для входу. Усі сеанси вашого облікового запису завершено.",
  'zh-Hans': () => '工作区管理员已将一种来自身份提供商的登录方式与你的账户取消关联，它已不能再用于登录。你账户的所有会话均已退出登录。',
  ko: () => '워크스페이스 관리자가 ID 공급자의 로그인 방법과 계정의 연결을 해제했습니다. 더 이상 로그인에 사용할 수 없습니다. 계정의 모든 세션이 로그아웃되었습니다.',
})

// scim-offboarding-builder.ts. Recipients may include people the directory just removed, so the
// copy reveals no state (who is pending, how many admins remain).
export const scimOffboardingDeferredSubject = byLang<[]>({
  en: () => 'A directory change needs an administrator',
  ja: () => 'ディレクトリの変更に管理者の対応が必要です',
  de: () => 'Eine Verzeichnisänderung erfordert eine Administratorin oder einen Administrator',
  fr: () => 'Une modification de l\'annuaire nécessite un administrateur',
  es: () => 'Un cambio en el directorio requiere un administrador',
  it: () => 'Una modifica alla directory richiede un amministratore',
  nl: () => 'Een directorywijziging vereist een beheerder',
  'pt-BR': () => 'Uma alteração no diretório precisa de um administrador',
  ru: () => 'Изменение в каталоге требует внимания администратора',
  uk: () => 'Зміна в каталозі потребує уваги адміністратора',
  'zh-Hans': () => '目录变更需要管理员处理',
  ko: () => '디렉터리 변경에 관리자 조치가 필요합니다',
})
export const scimOffboardingDeferredBody = byLang<[]>({
  en: () =>
    'A change made through your identity provider could not be completed. Please contact an '
    + 'administrator of this workspace.\n\n'
    + 'If you operate this server, run `pnpm tenant:login-methods` or `pnpm tenant:local-admin` '
    + 'to restore access.',
  ja: () =>
    'ID プロバイダーからの変更を完了できませんでした。このワークスペースの管理者にご連絡ください。\n\n'
    + 'サーバーの運用担当者の方は、`pnpm tenant:login-methods` または `pnpm tenant:local-admin` '
    + 'でアクセスを復旧できます。',
  de: () =>
    'Eine über Ihren Identitätsanbieter vorgenommene Änderung konnte nicht abgeschlossen werden. Bitte wenden Sie sich an '
    + 'eine Administratorin oder einen Administrator dieses Arbeitsbereichs.\n\n'
    + 'Wenn Sie diesen Server betreiben, führen Sie `pnpm tenant:login-methods` oder `pnpm tenant:local-admin` aus, '
    + 'um den Zugriff wiederherzustellen.',
  fr: () =>
    "Une modification effectuée via votre fournisseur d'identité n'a pas pu être terminée. Veuillez contacter un "
    + 'administrateur de cet espace de travail.\n\n'
    + 'Si vous exploitez ce serveur, exécutez `pnpm tenant:login-methods` ou `pnpm tenant:local-admin` '
    + "pour rétablir l'accès.",
  es: () =>
    'No se pudo completar un cambio realizado a través de tu proveedor de identidad. Ponte en contacto con un '
    + 'administrador de este espacio de trabajo.\n\n'
    + 'Si operas este servidor, ejecuta `pnpm tenant:login-methods` o `pnpm tenant:local-admin` '
    + 'para restaurar el acceso.',
  it: () =>
    'Non è stato possibile completare una modifica effettuata tramite il tuo provider di identità. Contatta un '
    + 'amministratore di questo spazio di lavoro.\n\n'
    + 'Se gestisci questo server, esegui `pnpm tenant:login-methods` o `pnpm tenant:local-admin` '
    + "per ripristinare l'accesso.",
  nl: () =>
    'Een wijziging via je identiteitsprovider kon niet worden voltooid. Neem contact op met een '
    + 'beheerder van deze werkruimte.\n\n'
    + 'Als je deze server beheert, voer dan `pnpm tenant:login-methods` of `pnpm tenant:local-admin` uit '
    + 'om de toegang te herstellen.',
  'pt-BR': () =>
    'Não foi possível concluir uma alteração feita pelo seu provedor de identidade. Entre em contato com um '
    + 'administrador deste workspace.\n\n'
    + 'Se você opera este servidor, execute `pnpm tenant:login-methods` ou `pnpm tenant:local-admin` '
    + 'para restaurar o acesso.',
  ru: () =>
    'Не удалось завершить изменение, внесённое через вашего провайдера идентификации. Обратитесь к '
    + 'администратору этого рабочего пространства.\n\n'
    + 'Если вы управляете этим сервером, выполните `pnpm tenant:login-methods` или `pnpm tenant:local-admin`, '
    + 'чтобы восстановить доступ.',
  uk: () =>
    'Не вдалося завершити зміну, внесену через вашого провайдера ідентифікації. Зверніться до '
    + 'адміністратора цього робочого простору.\n\n'
    + 'Якщо ви керуєте цим сервером, виконайте `pnpm tenant:login-methods` або `pnpm tenant:local-admin`, '
    + 'щоб відновити доступ.',
  'zh-Hans': () =>
    '通过你的身份提供方发起的变更未能完成，请联系此工作区的管理员处理。\n\n'
    + '如果你是该服务器的运维人员，可运行 `pnpm tenant:login-methods` 或 `pnpm tenant:local-admin` 以恢复访问。',
  ko: () =>
    'ID 공급자를 통한 변경 작업을 완료하지 못했습니다. 이 워크스페이스의 관리자에게 문의해 주세요.\n\n'
    + '이 서버를 운영 중이라면 `pnpm tenant:login-methods` 또는 `pnpm tenant:local-admin` 명령으로 '
    + '접근 권한을 복구할 수 있습니다.',
})

// routes/email-unsubscribe.ts
export const unsubKindMention = byLang<[]>({
  en: () => 'mention email',
  ja: () => 'メンション通知メール',
  de: () => 'Erwähnungs-E-Mail',
  fr: () => 'e-mail de mention',
  es: () => 'correo de mención',
  it: () => 'email di menzione',
  nl: () => 'vermeldingsmail',
  'pt-BR': () => 'e-mail de menção',
  ru: () => 'письмо об упоминании',
  uk: () => 'лист про згадку',
  'zh-Hans': () => '提及通知邮件',
  ko: () => '멘션 알림 메일',
})
export const unsubKindDigest = byLang<[]>({
  en: () => 'digest email',
  ja: () => '1 日のまとめメール',
  de: () => 'Zusammenfassungs-E-Mail',
  fr: () => 'e-mail de résumé',
  es: () => 'correo de resumen',
  it: () => 'email di riepilogo',
  nl: () => 'overzichtsmail',
  'pt-BR': () => 'e-mail de resumo',
  ru: () => 'сводное письмо',
  uk: () => 'дайджест-лист',
  'zh-Hans': () => '摘要邮件',
  ko: () => '다이제스트 메일',
})
export const unsubTitle = byLang<[string]>({
  en: (brand) => `Unsubscribe from ${brand}`,
  ja: (brand) => `${brand} の配信停止`,
  de: (brand) => `Von ${brand} abmelden`,
  fr: (brand) => `Se désabonner de ${brand}`,
  es: (brand) => `Cancelar suscripción a ${brand}`,
  it: (brand) => `Annulla iscrizione a ${brand}`,
  nl: (brand) => `Afmelden bij ${brand}`,
  'pt-BR': (brand) => `Cancelar inscrição em ${brand}`,
  ru: (brand) => `Отписаться от ${brand}`,
  uk: (brand) => `Відписатися від ${brand}`,
  'zh-Hans': (brand) => `退订 ${brand}`,
  ko: (brand) => `${brand} 수신 취소`,
})
export const unsubHeading = byLang<[string]>({
  en: (kind) => `Stop receiving ${kind}?`,
  ja: (kind) => `${kind}の配信を停止しますか？`,
  de: (kind) => `${kind} nicht mehr erhalten?`,
  fr: (kind) => `Ne plus recevoir de ${kind} ?`,
  es: (kind) => `¿Dejar de recibir ${kind}?`,
  it: (kind) => `Non ricevere più ${kind}?`,
  nl: (kind) => `Geen ${kind} meer ontvangen?`,
  'pt-BR': (kind) => `Parar de receber ${kind}?`,
  ru: (kind) => `Больше не получать «${kind}»?`,
  uk: (kind) => `Більше не отримувати «${kind}»?`,
  'zh-Hans': (kind) => `不再接收${kind}？`,
  ko: (kind) => `${kind} 수신을 중지할까요?`,
})
export const unsubBody = byLang<[string, string]>({
  en: (kind, brand) =>
    `This turns off ${kind} from ${brand} for your account. You can turn it back on any time in your account settings.`,
  ja: (kind, brand) =>
    `配信を停止すると、${brand} からの${kind}は届かなくなります。アカウント設定からいつでも再開できます。`,
  de: (kind, brand) =>
    `Damit schalten Sie ${kind} von ${brand} für Ihr Konto aus. Sie können sie jederzeit in Ihren Kontoeinstellungen wieder einschalten.`,
  fr: (kind, brand) =>
    `Cela désactive le ${kind} de ${brand} pour votre compte. Vous pouvez le réactiver à tout moment dans les paramètres de votre compte.`,
  es: (kind, brand) =>
    `Esto desactiva el ${kind} de ${brand} para tu cuenta. Puedes volver a activarlo en cualquier momento desde la configuración de tu cuenta.`,
  it: (kind, brand) =>
    `Questo disattiva ${kind} da ${brand} per il tuo account. Puoi riattivarlo in qualsiasi momento dalle impostazioni del tuo account.`,
  nl: (kind, brand) =>
    `Hiermee schakel je ${kind} van ${brand} uit voor je account. Je kunt dit op elk moment weer aanzetten in je accountinstellingen.`,
  'pt-BR': (kind, brand) =>
    `Isso desativa ${kind} de ${brand} para sua conta. Você pode reativar a qualquer momento nas configurações da sua conta.`,
  ru: (kind, brand) =>
    `Это отключит «${kind}» от ${brand} для вашей учётной записи. Вы можете снова включить их в любой момент в настройках учётной записи.`,
  uk: (kind, brand) =>
    `Це вимкне «${kind}» від ${brand} для вашого облікового запису. Ви можете знову увімкнути їх будь-коли в налаштуваннях облікового запису.`,
  'zh-Hans': (kind, brand) =>
    `此操作将关闭你账户来自 ${brand} 的${kind}。你可以随时在账户设置中重新开启。`,
  ko: (kind, brand) =>
    `이 작업으로 계정에서 ${brand}의 ${kind} 수신이 꺼집니다. 계정 설정에서 언제든지 다시 켤 수 있습니다.`,
})
export const unsubscribeButton = byLang<[]>({
  en: () => 'Unsubscribe',
  ja: () => '配信停止',
  de: () => 'Abbestellen',
  fr: () => 'Se désabonner',
  es: () => 'Cancelar suscripción',
  it: () => 'Annulla iscrizione',
  nl: () => 'Afmelden',
  'pt-BR': () => 'Cancelar inscrição',
  ru: () => 'Отписаться',
  uk: () => 'Відписатися',
  'zh-Hans': () => '退订',
  ko: () => '수신 취소',
})
export const unsubscribedTitle = byLang<[]>({
  en: () => 'Unsubscribed',
  ja: () => '配信停止しました',
  de: () => 'Abgemeldet',
  fr: () => 'Désabonné',
  es: () => 'Suscripción cancelada',
  it: () => 'Iscrizione annullata',
  nl: () => 'Afgemeld',
  'pt-BR': () => 'Inscrição cancelada',
  ru: () => 'Отписка выполнена',
  uk: () => 'Відписку виконано',
  'zh-Hans': () => '已退订',
  ko: () => '수신 취소됨',
})
export const unsubscribedBody = byLang<[]>({
  en: () => 'Unsubscribed. You can re-enable this email in your account settings.',
  ja: () => '配信を停止しました。アカウント設定からいつでも再開できます。',
  de: () => 'Abgemeldet. Sie können diese E-Mail in Ihren Kontoeinstellungen wieder aktivieren.',
  fr: () => 'Désabonné. Vous pouvez réactiver cet e-mail dans les paramètres de votre compte.',
  es: () => 'Suscripción cancelada. Puedes volver a activar este correo en la configuración de tu cuenta.',
  it: () => "Iscrizione annullata. Puoi riattivare questa email dalle impostazioni del tuo account.",
  nl: () => 'Afgemeld. Je kunt deze e-mail weer inschakelen in je accountinstellingen.',
  'pt-BR': () => 'Inscrição cancelada. Você pode reativar este e-mail nas configurações da sua conta.',
  ru: () => 'Отписка выполнена. Вы можете снова включить это письмо в настройках учётной записи.',
  uk: () => 'Відписку виконано. Ви можете знову увімкнути цей лист у налаштуваннях облікового запису.',
  'zh-Hans': () => '已退订。你可以随时在账户设置中重新启用此邮件。',
  ko: () => '수신이 취소되었습니다. 계정 설정에서 언제든지 다시 활성화할 수 있습니다.',
})

// routes/auth-local.ts: password reset mail (reset-message.ts).
export const resetSubject = byLang<[string]>({
  en: (product) => `Reset your ${product} password`,
  ja: (product) => `${product} のパスワード再設定`,
  de: (product) => `Setzen Sie Ihr ${product}-Passwort zurück`,
  fr: (product) => `Réinitialisez votre mot de passe ${product}`,
  es: (product) => `Restablece tu contraseña de ${product}`,
  it: (product) => `Reimposta la tua password di ${product}`,
  nl: (product) => `Stel je ${product}-wachtwoord opnieuw in`,
  'pt-BR': (product) => `Redefina sua senha do ${product}`,
  ru: (product) => `Сброс пароля в ${product}`,
  uk: (product) => `Скидання пароля в ${product}`,
  'zh-Hans': (product) => `重置你的 ${product} 密码`,
  ko: (product) => `${product} 비밀번호 재설정`,
})
export const resetIntro = byLang<[]>({
  en: () => 'Someone asked to reset the password for this address.',
  ja: () => 'このメールアドレスのアカウントについて、パスワードの再設定を受け付けました。',
  de: () => 'Jemand hat gebeten, das Passwort für diese Adresse zurückzusetzen.',
  fr: () => "Quelqu'un a demandé la réinitialisation du mot de passe de cette adresse.",
  es: () => 'Alguien solicitó restablecer la contraseña de esta dirección.',
  it: () => 'Qualcuno ha richiesto la reimpostazione della password per questo indirizzo.',
  nl: () => 'Iemand heeft gevraagd om het wachtwoord voor dit adres opnieuw in te stellen.',
  'pt-BR': () => 'Alguém solicitou a redefinição da senha para este endereço.',
  ru: () => 'Кто-то запросил сброс пароля для этого адреса.',
  uk: () => 'Хтось запросив скидання пароля для цієї адреси.',
  'zh-Hans': () => '有人请求重置此邮箱地址的密码。',
  ko: () => '이 주소의 비밀번호 재설정이 요청되었습니다.',
})
export const resetLinkLabel = byLang<[]>({
  en: () => 'Choose a new password',
  ja: () => '新しいパスワードを設定する',
  de: () => 'Neues Passwort wählen',
  fr: () => 'Choisir un nouveau mot de passe',
  es: () => 'Elegir una nueva contraseña',
  it: () => 'Scegli una nuova password',
  nl: () => 'Kies een nieuw wachtwoord',
  'pt-BR': () => 'Escolher uma nova senha',
  ru: () => 'Выбрать новый пароль',
  uk: () => 'Вибрати новий пароль',
  'zh-Hans': () => '设置新密码',
  ko: () => '새 비밀번호 설정',
})
export const resetLinkHint = byLang<[]>({
  en: () => 'The link works for one hour.',
  ja: () => 'リンクの有効期限は 1 時間です。',
  de: () => 'Der Link ist eine Stunde lang gültig.',
  fr: () => 'Le lien est valable une heure.',
  es: () => 'El enlace es válido durante una hora.',
  it: () => "Il link è valido per un'ora.",
  nl: () => 'De link is een uur geldig.',
  'pt-BR': () => 'O link é válido por uma hora.',
  ru: () => 'Ссылка действует один час.',
  uk: () => 'Посилання дійсне протягом години.',
  'zh-Hans': () => '链接有效期为一小时。',
  ko: () => '링크는 1시간 동안 유효합니다.',
})
export const resetIgnore = byLang<[]>({
  en: () => 'If it was not you, you can ignore this — nothing has changed.',
  ja: () => '心当たりがない場合は、このメールを無視してください。パスワードは変更されません。',
  de: () => 'Wenn Sie das nicht waren, können Sie diese E-Mail ignorieren — es hat sich nichts geändert.',
  fr: () => "Si ce n'était pas vous, vous pouvez ignorer ce message — rien n'a changé.",
  es: () => 'Si no fuiste tú, puedes ignorar esto: no ha cambiado nada.',
  it: () => 'Se non sei stato tu, puoi ignorare questo messaggio: non è cambiato nulla.',
  nl: () => 'Als jij dit niet was, kun je dit negeren — er is niets veranderd.',
  'pt-BR': () => 'Se não foi você, pode ignorar esta mensagem — nada foi alterado.',
  ru: () => 'Если это были не вы, просто проигнорируйте это письмо — ничего не изменилось.',
  uk: () => 'Якщо це були не ви, просто проігноруйте цей лист — нічого не змінилося.',
  'zh-Hans': () => '如果这不是你本人的操作，可以忽略此邮件——你的密码不会发生任何变化。',
  ko: () => '본인이 아니라면 이 메일을 무시하셔도 됩니다. 아무것도 변경되지 않습니다.',
})
// routes/members.ts: invitation mail (invite-message.ts), used for create and reissue.
export const inviteSubject = byLang<[string, string]>({
  en: (slug, product) => `You're invited to ${slug} on ${product}`,
  ja: (slug, product) => `${product} の ${slug} に招待されました`,
  de: (slug, product) => `Sie sind zu ${slug} auf ${product} eingeladen`,
  fr: (slug, product) => `Vous êtes invité(e) à ${slug} sur ${product}`,
  es: (slug, product) => `Estás invitado a ${slug} en ${product}`,
  it: (slug, product) => `Sei stato invitato a ${slug} su ${product}`,
  nl: (slug, product) => `Je bent uitgenodigd voor ${slug} op ${product}`,
  'pt-BR': (slug, product) => `Você foi convidado para ${slug} no ${product}`,
  ru: (slug, product) => `Вас пригласили в ${slug} на ${product}`,
  uk: (slug, product) => `Вас запросили до ${slug} на ${product}`,
  'zh-Hans': (slug, product) => `你已被邀请加入 ${product} 上的 ${slug}`,
  ko: (slug, product) => `${product}의 ${slug}에 초대되었습니다`,
})
export const inviteSentence = byLang<[string, string]>({
  en: (slug, product) => `You've been invited to join ${slug} on ${product}.`,
  ja: (slug, product) => `${product} の ${slug} に招待されました。`,
  de: (slug, product) => `Sie wurden eingeladen, ${slug} auf ${product} beizutreten.`,
  fr: (slug, product) => `Vous avez été invité(e) à rejoindre ${slug} sur ${product}.`,
  es: (slug, product) => `Te han invitado a unirte a ${slug} en ${product}.`,
  it: (slug, product) => `Sei stato invitato a unirti a ${slug} su ${product}.`,
  nl: (slug, product) => `Je bent uitgenodigd om lid te worden van ${slug} op ${product}.`,
  'pt-BR': (slug, product) => `Você foi convidado a participar de ${slug} no ${product}.`,
  ru: (slug, product) => `Вас пригласили присоединиться к ${slug} на ${product}.`,
  uk: (slug, product) => `Вас запросили приєднатися до ${slug} на ${product}.`,
  'zh-Hans': (slug, product) => `你已被邀请加入 ${product} 上的 ${slug}。`,
  ko: (slug, product) => `${product}의 ${slug}에 참여하도록 초대되었습니다.`,
})
export const inviteAcceptLabel = byLang<[]>({
  en: () => 'Accept your invitation',
  ja: () => '招待を承諾する',
  de: () => 'Einladung annehmen',
  fr: () => "Accepter l'invitation",
  es: () => 'Aceptar tu invitación',
  it: () => 'Accetta il tuo invito',
  nl: () => 'Uitnodiging accepteren',
  'pt-BR': () => 'Aceitar seu convite',
  ru: () => 'Принять приглашение',
  uk: () => 'Прийняти запрошення',
  'zh-Hans': () => '接受邀请',
  ko: () => '초대 수락',
})
export const inviteSentenceBy = byLang<[inviter: string, workspace: string, product: string]>({
  en: (inviter, workspace, product) => `${inviter} invited you to join ${workspace} on ${product}.`,
  ja: (inviter, workspace, product) => `${inviter} さんが、あなたを ${product} の ${workspace} に招待しました。`,
  de: (inviter, workspace, product) => `${inviter} hat Sie eingeladen, ${workspace} auf ${product} beizutreten.`,
  fr: (inviter, workspace, product) => `${inviter} vous invite à rejoindre ${workspace} sur ${product}.`,
  es: (inviter, workspace, product) => `${inviter} te ha invitado a unirte a ${workspace} en ${product}.`,
  it: (inviter, workspace, product) => `${inviter} ti ha invitato a unirti a ${workspace} su ${product}.`,
  nl: (inviter, workspace, product) => `${inviter} heeft je uitgenodigd om lid te worden van ${workspace} op ${product}.`,
  'pt-BR': (inviter, workspace, product) => `${inviter} convidou você a participar de ${workspace} no ${product}.`,
  ru: (inviter, workspace, product) => `${inviter} приглашает вас присоединиться к ${workspace} на ${product}.`,
  uk: (inviter, workspace, product) => `${inviter} запрошує вас приєднатися до ${workspace} на ${product}.`,
  'zh-Hans': (inviter, workspace, product) => `${inviter} 邀请你加入 ${product} 上的 ${workspace}。`,
  ko: (inviter, workspace, product) => `${inviter}님이 ${product}의 ${workspace}에 초대했습니다.`,
})
export const inviteExpires = byLang<[when: string]>({
  en: (when) => `The invitation link works until ${when}.`,
  ja: (when) => `招待リンクの有効期限は ${when} です。`,
  de: (when) => `Der Einladungslink ist bis ${when} gültig.`,
  fr: (when) => `Le lien d'invitation est valable jusqu'au ${when}.`,
  es: (when) => `El enlace de la invitación es válido hasta el ${when}.`,
  it: (when) => `Il link dell'invito è valido fino al ${when}.`,
  nl: (when) => `De uitnodigingslink is geldig tot ${when}.`,
  'pt-BR': (when) => `O link do convite é válido até ${when}.`,
  ru: (when) => `Ссылка в приглашении действует до ${when}.`,
  uk: (when) => `Посилання в запрошенні дійсне до ${when}.`,
  'zh-Hans': (when) => `邀请链接的有效期至 ${when}。`,
  ko: (when) => `초대 링크는 ${when}까지 유효합니다.`,
})
export const inviteIgnore = byLang<[]>({
  en: () => 'If you do not know why you received this invitation, you can ignore this email. Nothing happens unless you accept it.',
  ja: () => '心当たりがない場合は、このメールを無視してください。承諾しない限り、何も起こりません。',
  de: () => 'Wenn Sie nicht wissen, warum Sie diese Einladung erhalten haben, können Sie diese E-Mail ignorieren. Solange Sie nicht annehmen, geschieht nichts.',
  fr: () => "Si vous ne savez pas pourquoi vous recevez cette invitation, vous pouvez ignorer cet e-mail. Rien ne se passe tant que vous ne l'acceptez pas.",
  es: () => 'Si no sabes por qué has recibido esta invitación, puedes ignorar este correo. No ocurre nada a menos que la aceptes.',
  it: () => 'Se non sai perché hai ricevuto questo invito, puoi ignorare questa email. Non succede nulla finché non lo accetti.',
  nl: () => 'Weet je niet waarom je deze uitnodiging hebt gekregen, dan kun je deze e-mail negeren. Er gebeurt niets zolang je de uitnodiging niet accepteert.',
  'pt-BR': () => 'Se você não sabe por que recebeu este convite, pode ignorar este e-mail. Nada acontece a menos que você o aceite.',
  ru: () => 'Если вы не знаете, почему получили это приглашение, просто проигнорируйте это письмо. Пока вы его не примете, ничего не произойдёт.',
  uk: () => 'Якщо ви не знаєте, чому отримали це запрошення, просто проігноруйте цей лист. Поки ви його не приймете, нічого не станеться.',
  'zh-Hans': () => '如果你不清楚为何收到此邀请，可以忽略此邮件。只要不接受，就不会发生任何事情。',
  ko: () => '이 초대를 받은 이유를 모르신다면 이 메일을 무시하셔도 됩니다. 수락하지 않으면 아무 일도 일어나지 않습니다.',
})
// routes/auth-local.ts: one-time code that confirms the invited address before a password account
// is created (invite-message.ts).
export const inviteCodeSubject = byLang<[string]>({
  en: (slug) => `Your code to join ${slug}`,
  ja: (slug) => `${slug} への参加に使う確認コード`,
  de: (slug) => `Ihr Code zum Beitritt zu ${slug}`,
  fr: (slug) => `Votre code pour rejoindre ${slug}`,
  es: (slug) => `Tu código para unirte a ${slug}`,
  it: (slug) => `Il tuo codice per unirti a ${slug}`,
  nl: (slug) => `Je code om lid te worden van ${slug}`,
  'pt-BR': (slug) => `Seu código para entrar em ${slug}`,
  ru: (slug) => `Ваш код для входа в ${slug}`,
  uk: (slug) => `Ваш код для приєднання до ${slug}`,
  'zh-Hans': (slug) => `加入 ${slug} 的验证码`,
  ko: (slug) => `${slug} 참여용 확인 코드`,
})
export const inviteCodeIntro = byLang<[string]>({
  en: (slug) => `Enter this code on the invitation page to finish joining ${slug}:`,
  ja: (slug) => `招待ページで次のコードを入力すると、${slug} への参加が完了します。`,
  de: (slug) => `Geben Sie diesen Code auf der Einladungsseite ein, um den Beitritt zu ${slug} abzuschließen:`,
  fr: (slug) => `Saisissez ce code sur la page d'invitation pour finaliser votre arrivée dans ${slug} :`,
  es: (slug) => `Introduce este código en la página de la invitación para terminar de unirte a ${slug}:`,
  it: (slug) => `Inserisci questo codice nella pagina dell'invito per completare l'accesso a ${slug}:`,
  nl: (slug) => `Voer deze code in op de uitnodigingspagina om je aanmelding bij ${slug} af te ronden:`,
  'pt-BR': (slug) => `Digite este código na página do convite para concluir sua entrada em ${slug}:`,
  ru: (slug) => `Введите этот код на странице приглашения, чтобы завершить вход в ${slug}:`,
  uk: (slug) => `Введіть цей код на сторінці запрошення, щоб завершити приєднання до ${slug}:`,
  'zh-Hans': (slug) => `在邀请页面输入此验证码，即可完成加入 ${slug}：`,
  ko: (slug) => `초대 페이지에 이 코드를 입력하면 ${slug} 참여가 완료됩니다:`,
})
export const inviteCodeExpiry = byLang<[]>({
  en: () => 'The code works for 15 minutes.',
  ja: () => 'コードの有効期限は 15 分です。',
  de: () => 'Der Code ist 15 Minuten lang gültig.',
  fr: () => 'Le code est valable 15 minutes.',
  es: () => 'El código es válido durante 15 minutos.',
  it: () => 'Il codice è valido per 15 minuti.',
  nl: () => 'De code is 15 minuten geldig.',
  'pt-BR': () => 'O código é válido por 15 minutos.',
  ru: () => 'Код действует 15 минут.',
  uk: () => 'Код дійсний протягом 15 хвилин.',
  'zh-Hans': () => '验证码有效期为 15 分钟。',
  ko: () => '코드는 15분 동안 유효합니다.',
})
export const inviteCodeIgnore = byLang<[]>({
  en: () => 'If you did not try to accept an invitation, you can ignore this — nothing has been created.',
  ja: () => '招待を承諾しようとした覚えがない場合は、このメールを無視してください。アカウントは作成されません。',
  de: () => 'Wenn Sie keine Einladung annehmen wollten, können Sie diese E-Mail ignorieren — es wurde nichts angelegt.',
  fr: () => "Si vous n'avez pas essayé d'accepter une invitation, vous pouvez ignorer ce message — rien n'a été créé.",
  es: () => 'Si no intentaste aceptar una invitación, puedes ignorar esto: no se ha creado nada.',
  it: () => 'Se non hai provato ad accettare un invito, puoi ignorare questo messaggio: non è stato creato nulla.',
  nl: () => 'Als je niet hebt geprobeerd een uitnodiging te accepteren, kun je dit negeren — er is niets aangemaakt.',
  'pt-BR': () => 'Se você não tentou aceitar um convite, pode ignorar esta mensagem — nada foi criado.',
  ru: () => 'Если вы не пытались принять приглашение, просто проигнорируйте это письмо — ничего не создано.',
  uk: () => 'Якщо ви не намагалися прийняти запрошення, просто проігноруйте цей лист — нічого не створено.',
  'zh-Hans': () => '如果你没有尝试接受邀请，可以忽略此邮件——不会创建任何账户。',
  ko: () => '초대를 수락하려 한 적이 없다면 이 메일을 무시하셔도 됩니다. 아무것도 생성되지 않았습니다.',
})
// Seat reduction notices (to the frozen member and to admins). Outbox rows carry no payload, so
// these take no arguments. The numbers are on the billing page.
export const seatOverageFrozenMemberSubject = byLang<[]>({
  en: () => 'Your access to this workspace was suspended',
  ja: () => 'このワークスペースへのアクセスが停止されました',
  de: () => 'Ihr Zugriff auf diesen Arbeitsbereich wurde ausgesetzt',
  fr: () => "Votre accès à cet espace de travail a été suspendu",
  es: () => 'Tu acceso a este espacio de trabajo se ha suspendido',
  it: () => 'Il tuo accesso a questo spazio di lavoro è stato sospeso',
  nl: () => 'Je toegang tot deze werkruimte is opgeschort',
  'pt-BR': () => 'Seu acesso a este espaço de trabalho foi suspenso',
  ru: () => 'Ваш доступ к этому рабочему пространству приостановлен',
  uk: () => 'Ваш доступ до цього робочого простору призупинено',
  'zh-Hans': () => '你对此工作区的访问已被暂停',
  ko: () => '이 워크스페이스에 대한 접근이 중지되었습니다',
})
export const seatOverageFrozenMemberBody = byLang<[]>({
  en: () =>
    'Your access to this workspace was suspended because the workspace has fewer paid seats than members. '
    + 'Nothing you wrote was deleted.\n\n'
    + 'Please ask a workspace administrator if you believe this is a mistake.',
  ja: () =>
    'このワークスペースの有料の席数がメンバー数より少ないため、アクセスを停止しました。'
    + '書いた内容は削除されません。\n\n'
    + '心当たりがない場合は、ワークスペースの管理者にお問い合わせください。',
  de: () =>
    'Ihr Zugriff auf diesen Arbeitsbereich wurde ausgesetzt, weil der Arbeitsbereich weniger bezahlte Plätze als Mitglieder hat. '
    + 'Nichts von dem, was Sie geschrieben haben, wurde gelöscht.\n\n'
    + 'Wenden Sie sich bitte an eine Administratorin oder einen Administrator des Arbeitsbereichs, wenn Sie glauben, dass dies ein Irrtum ist.',
  fr: () =>
    "Votre accès à cet espace de travail a été suspendu, car l'espace compte moins de places payantes que de membres. "
    + "Rien de ce que vous avez écrit n'a été supprimé.\n\n"
    + "Veuillez contacter un administrateur de l'espace de travail si vous pensez qu'il s'agit d'une erreur.",
  es: () =>
    'Tu acceso a este espacio de trabajo se ha suspendido porque el espacio tiene menos plazas de pago que miembros. '
    + 'No se ha eliminado nada de lo que escribiste.\n\n'
    + 'Ponte en contacto con un administrador del espacio de trabajo si crees que se trata de un error.',
  it: () =>
    'Il tuo accesso a questo spazio di lavoro è stato sospeso perché lo spazio ha meno posti a pagamento che membri. '
    + 'Nulla di ciò che hai scritto è stato eliminato.\n\n'
    + "Contatta un amministratore dello spazio di lavoro se ritieni che si tratti di un errore.",
  nl: () =>
    'Je toegang tot deze werkruimte is opgeschort omdat de werkruimte minder betaalde plekken heeft dan leden. '
    + 'Niets van wat je hebt geschreven is verwijderd.\n\n'
    + 'Neem contact op met een beheerder van de werkruimte als je denkt dat dit een vergissing is.',
  'pt-BR': () =>
    'Seu acesso a este espaço de trabalho foi suspenso porque o espaço tem menos assentos pagos do que membros. '
    + 'Nada do que você escreveu foi excluído.\n\n'
    + 'Fale com um administrador do espaço de trabalho se você acha que isso foi um engano.',
  ru: () =>
    'Ваш доступ к этому рабочему пространству приостановлен, потому что оплаченных мест в нём меньше, чем участников. '
    + 'Ничего из написанного вами не удалено.\n\n'
    + 'Если вы считаете, что это ошибка, обратитесь к администратору рабочего пространства.',
  uk: () =>
    'Ваш доступ до цього робочого простору призупинено, тому що оплачених місць у ньому менше, ніж учасників. '
    + 'Нічого з написаного вами не видалено.\n\n'
    + 'Якщо ви вважаєте, що це помилка, зверніться до адміністратора робочого простору.',
  'zh-Hans': () =>
    '此工作区已付费的席位少于成员数，因此你对它的访问已被暂停。你写的内容不会被删除。\n\n'
    + '如果你认为这是一个错误，请联系工作区管理员。',
  ko: () =>
    '이 워크스페이스의 유료 좌석 수가 멤버 수보다 적어서 접근이 중지되었습니다. '
    + '작성하신 내용은 삭제되지 않습니다.\n\n'
    + '오류라고 생각되시면 워크스페이스 관리자에게 문의해 주세요.',
})
export const seatOverageFrozenAdminSubject = byLang<[]>({
  en: () => 'Some members were suspended: not enough seats',
  ja: () => '席数が足りないため、一部のメンバーのアクセスが停止されました',
  de: () => 'Einige Mitglieder wurden ausgesetzt: nicht genug Plätze',
  fr: () => 'Certains membres ont été suspendus : pas assez de places',
  es: () => 'Se suspendió a algunos miembros: no hay plazas suficientes',
  it: () => 'Alcuni membri sono stati sospesi: posti insufficienti',
  nl: () => 'Sommige leden zijn opgeschort: te weinig plekken',
  'pt-BR': () => 'Alguns membros foram suspensos: assentos insuficientes',
  ru: () => 'Некоторые участники приостановлены: не хватает мест',
  uk: () => 'Деяких учасників призупинено: не вистачає місць',
  'zh-Hans': () => '席位不足，部分成员已被暂停',
  ko: () => '좌석이 부족하여 일부 멤버가 중지되었습니다',
})
export const seatOverageFrozenAdminBody = byLang<[]>({
  en: () =>
    'Some members were suspended because this workspace has fewer paid seats than members. '
    + 'Their data is kept, and adding seats brings them back.\n\n'
    + 'Open the billing page in the admin settings to see who was suspended, then add seats or remove members.',
  ja: () =>
    'このワークスペースの有料の席数がメンバー数より少ないため、一部のメンバーのアクセスが停止されました。'
    + 'データは残っています。席を追加すると、アクセスは再開されます。\n\n'
    + '管理設定の請求ページで対象のメンバーを確認し、席を追加するかメンバーを削除してください。',
  de: () =>
    'Einige Mitglieder wurden ausgesetzt, weil dieser Arbeitsbereich weniger bezahlte Plätze als Mitglieder hat. '
    + 'Ihre Daten bleiben erhalten, und zusätzliche Plätze holen sie zurück.\n\n'
    + 'Öffnen Sie die Abrechnungsseite in den Admin-Einstellungen, um zu sehen, wer ausgesetzt wurde, und fügen Sie dann Plätze hinzu oder entfernen Sie Mitglieder.',
  fr: () =>
    "Certains membres ont été suspendus, car cet espace de travail compte moins de places payantes que de membres. "
    + "Leurs données sont conservées, et l'ajout de places les rétablit.\n\n"
    + "Ouvrez la page de facturation dans les paramètres d'administration pour voir qui a été suspendu, puis ajoutez des places ou retirez des membres.",
  es: () =>
    'Se suspendió a algunos miembros porque este espacio de trabajo tiene menos plazas de pago que miembros. '
    + 'Sus datos se conservan, y al añadir plazas vuelven.\n\n'
    + 'Abre la página de facturación en los ajustes de administración para ver a quién se suspendió y luego añade plazas o elimina miembros.',
  it: () =>
    'Alcuni membri sono stati sospesi perché questo spazio di lavoro ha meno posti a pagamento che membri. '
    + 'I loro dati vengono conservati e aggiungendo posti tornano attivi.\n\n'
    + "Apri la pagina di fatturazione nelle impostazioni di amministrazione per vedere chi è stato sospeso, poi aggiungi posti o rimuovi membri.",
  nl: () =>
    'Sommige leden zijn opgeschort omdat deze werkruimte minder betaalde plekken heeft dan leden. '
    + 'Hun gegevens blijven bewaard en met extra plekken komen ze terug.\n\n'
    + 'Open de factuurpagina in de beheerinstellingen om te zien wie is opgeschort, en voeg dan plekken toe of verwijder leden.',
  'pt-BR': () =>
    'Alguns membros foram suspensos porque este espaço de trabalho tem menos assentos pagos do que membros. '
    + 'Os dados deles são mantidos, e adicionar assentos os traz de volta.\n\n'
    + 'Abra a página de cobrança nas configurações de administração para ver quem foi suspenso e depois adicione assentos ou remova membros.',
  ru: () =>
    'Некоторые участники приостановлены, потому что оплаченных мест в этом рабочем пространстве меньше, чем участников. '
    + 'Их данные сохранены, а добавление мест вернёт их.\n\n'
    + 'Откройте страницу оплаты в настройках администратора, чтобы увидеть, кто приостановлен, затем добавьте места или удалите участников.',
  uk: () =>
    'Деяких учасників призупинено, тому що оплачених місць у цьому робочому просторі менше, ніж учасників. '
    + 'Їхні дані збережено, а додавання місць поверне їх.\n\n'
    + 'Відкрийте сторінку оплати в налаштуваннях адміністратора, щоб побачити, кого призупинено, а потім додайте місця або видаліть учасників.',
  'zh-Hans': () =>
    '此工作区已付费的席位少于成员数，因此部分成员已被暂停。他们的数据会保留，增加席位后即可恢复。\n\n'
    + '请在管理设置中打开账单页面，查看被暂停的成员，然后增加席位或移除成员。',
  ko: () =>
    '이 워크스페이스의 유료 좌석 수가 멤버 수보다 적어서 일부 멤버가 중지되었습니다. '
    + '데이터는 그대로 남아 있으며 좌석을 추가하면 다시 사용할 수 있습니다.\n\n'
    + '관리 설정의 결제 페이지에서 중지된 멤버를 확인한 뒤 좌석을 추가하거나 멤버를 제거해 주세요.',
})

// Sent to every admin when the paid seat count changes through POST /billing/seats. No payload,
// the count and charge are on the billing page.
export const seatQuantityChangedAdminSubject = byLang<[]>({
  en: () => 'The paid seat count changed for this workspace',
  ja: () => 'このワークスペースの有料席数が変更されました',
  de: () => 'Die Anzahl der bezahlten Plätze für diesen Arbeitsbereich hat sich geändert',
  fr: () => 'Le nombre de places payantes de cet espace de travail a changé',
  es: () => 'El número de plazas de pago de este espacio de trabajo ha cambiado',
  it: () => 'Il numero di posti a pagamento per questo spazio di lavoro è cambiato',
  nl: () => 'Het aantal betaalde plekken voor deze werkruimte is gewijzigd',
  'pt-BR': () => 'O número de assentos pagos deste espaço de trabalho foi alterado',
  ru: () => 'Изменилось количество оплаченных мест в этом рабочем пространстве',
  uk: () => 'Кількість оплачених місць у цьому робочому просторі змінилася',
  'zh-Hans': () => '此工作区的付费席位数已更改',
  ko: () => '이 워크스페이스의 유료 좌석 수가 변경되었습니다',
})
export const seatQuantityChangedAdminBody = byLang<[]>({
  en: () =>
    'A workspace administrator changed the number of paid seats for this workspace. '
    + "This changes what the workspace is charged.\n\n"
    + 'Open the billing page in the admin settings to see the current seat count and the charge.',
  ja: () =>
    'ワークスペースの管理者が有料席数を変更しました。これにより請求額が変わります。\n\n'
    + '管理設定の請求ページで現在の席数と請求額を確認してください。',
  de: () =>
    'Eine Administratorin oder ein Administrator hat die Anzahl der bezahlten Plätze für diesen Arbeitsbereich geändert. '
    + 'Dies ändert, was dem Arbeitsbereich in Rechnung gestellt wird.\n\n'
    + 'Öffnen Sie die Abrechnungsseite in den Admin-Einstellungen, um die aktuelle Platzanzahl und die Gebühr zu sehen.',
  fr: () =>
    "Un administrateur de l'espace de travail a modifié le nombre de places payantes de cet espace de travail. "
    + "Cela change ce qui est facturé à l'espace de travail.\n\n"
    + "Ouvrez la page de facturation dans les paramètres d'administration pour voir le nombre de places actuel et le montant facturé.",
  es: () =>
    'Un administrador del espacio de trabajo cambió el número de plazas de pago de este espacio de trabajo. '
    + 'Esto cambia lo que se le cobra al espacio de trabajo.\n\n'
    + 'Abre la página de facturación en los ajustes de administración para ver el número de plazas actual y el importe cobrado.',
  it: () =>
    'Un amministratore dello spazio di lavoro ha modificato il numero di posti a pagamento per questo spazio di lavoro. '
    + "Questo cambia l'importo addebitato allo spazio di lavoro.\n\n"
    + "Apri la pagina di fatturazione nelle impostazioni di amministrazione per vedere il numero di posti attuale e l'importo addebitato.",
  nl: () =>
    'Een beheerder van de werkruimte heeft het aantal betaalde plekken voor deze werkruimte gewijzigd. '
    + 'Dit verandert wat de werkruimte in rekening wordt gebracht.\n\n'
    + 'Open de factuurpagina in de beheerinstellingen om het huidige aantal plekken en het bedrag te zien.',
  'pt-BR': () =>
    'Um administrador do espaço de trabalho alterou o número de assentos pagos deste espaço de trabalho. '
    + 'Isso muda o valor cobrado do espaço de trabalho.\n\n'
    + 'Abra a página de cobrança nas configurações de administração para ver o número atual de assentos e o valor cobrado.',
  ru: () =>
    'Администратор рабочего пространства изменил количество оплаченных мест в этом рабочем пространстве. '
    + 'Это меняет сумму, которая будет начислена рабочему пространству.\n\n'
    + 'Откройте страницу оплаты в настройках администратора, чтобы увидеть текущее количество мест и сумму начисления.',
  uk: () =>
    'Адміністратор робочого простору змінив кількість оплачених місць у цьому робочому просторі. '
    + 'Це змінює суму, яку буде нараховано робочому простору.\n\n'
    + 'Відкрийте сторінку оплати в налаштуваннях адміністратора, щоб побачити поточну кількість місць і суму нарахування.',
  'zh-Hans': () =>
    '工作区管理员更改了此工作区的付费席位数。这会改变工作区的扣费金额。\n\n'
    + '请在管理设置中打开账单页面，查看当前席位数和扣费金额。',
  ko: () =>
    '워크스페이스 관리자가 이 워크스페이스의 유료 좌석 수를 변경했습니다. 이에 따라 청구 금액이 달라집니다.\n\n'
    + '관리 설정의 결제 페이지에서 현재 좌석 수와 청구 금액을 확인해 주세요.',
})

// An invite was accepted but buying the seat it needed failed (e.g. card declined). No admin is
// present at that moment, so this mail is how they find out. No payload.
export const inviteSeatChargeFailedAdminSubject = byLang<[]>({
  en: () => 'A new member could not be added: the seat charge failed',
  ja: () => '席の支払いに失敗したため、新しいメンバーを追加できませんでした',
  de: () => 'Ein neues Mitglied konnte nicht hinzugefügt werden: die Platzabrechnung ist fehlgeschlagen',
  fr: () => "Un nouveau membre n'a pas pu être ajouté : la facturation de la place a échoué",
  es: () => 'No se pudo añadir un nuevo miembro: el cobro de la plaza falló',
  it: () => 'Impossibile aggiungere un nuovo membro: addebito del posto non riuscito',
  nl: () => 'Een nieuw lid kon niet worden toegevoegd: het in rekening brengen van de plek is mislukt',
  'pt-BR': () => 'Não foi possível adicionar um novo membro: a cobrança do assento falhou',
  ru: () => 'Не удалось добавить нового участника: не удалось списать плату за место',
  uk: () => 'Не вдалося додати нового учасника: не вдалося списати плату за місце',
  'zh-Hans': () => '无法添加新成员：席位扣费失败',
  ko: () => '새 멤버를 추가하지 못했습니다: 좌석 비용 청구에 실패했습니다',
})
export const inviteSeatChargeFailedAdminBody = byLang<[]>({
  en: () =>
    'Somebody accepted an invitation to this workspace, but there was no room left on the paid plan and '
    + "the charge for the extra seat failed, so they were not added. Their invitation is still pending — "
    + "they can try again once the payment method on file is fixed.\n\n"
    + 'Open the billing page in the admin settings to see the payment method and the seat count.',
  ja: () =>
    'このワークスペースへの招待を承諾した方がいましたが、有料プランの席に空きがなく、追加の席の支払いにも失敗したため、'
    + 'メンバーに追加できませんでした。招待は保留のまま残っています。登録済みの支払い方法を直せば、招待された方はもう一度参加できます。\n\n'
    + '管理設定の請求ページで支払い方法と現在の席数を確認してください。',
  de: () =>
    'Jemand hat eine Einladung zu diesem Arbeitsbereich angenommen, aber es war kein Platz im bezahlten Plan '
    + 'mehr frei, und die Abrechnung für den zusätzlichen Platz ist fehlgeschlagen, sodass die Person nicht '
    + 'hinzugefügt wurde. Die Einladung ist weiterhin ausstehend — sie kann es erneut versuchen, sobald die '
    + 'hinterlegte Zahlungsmethode korrigiert ist.\n\n'
    + 'Öffnen Sie die Abrechnungsseite in den Admin-Einstellungen, um die Zahlungsmethode und die Platzanzahl zu sehen.',
  fr: () =>
    "Quelqu'un a accepté une invitation à cet espace de travail, mais il ne restait plus de place sur le "
    + "forfait payant et la facturation de la place supplémentaire a échoué, si bien que cette personne n'a "
    + "pas été ajoutée. Son invitation est toujours en attente — elle pourra réessayer une fois le moyen de "
    + "paiement enregistré corrigé.\n\n"
    + "Ouvrez la page de facturation dans les paramètres d'administration pour voir le moyen de paiement et le nombre de places.",
  es: () =>
    'Alguien aceptó una invitación a este espacio de trabajo, pero no quedaba espacio en el plan de pago y '
    + 'el cobro de la plaza adicional falló, por lo que no se le añadió. Su invitación sigue pendiente: '
    + 'podrá intentarlo de nuevo una vez que se corrija el método de pago registrado.\n\n'
    + 'Abre la página de facturación en los ajustes de administración para ver el método de pago y el número de plazas.',
  it: () =>
    'Qualcuno ha accettato un invito a questo spazio di lavoro, ma non c\'era più posto nel piano a pagamento '
    + "e l'addebito per il posto aggiuntivo non è riuscito, quindi non è stato aggiunto. Il suo invito è "
    + 'ancora in sospeso: potrà riprovare una volta corretto il metodo di pagamento registrato.\n\n'
    + "Apri la pagina di fatturazione nelle impostazioni di amministrazione per vedere il metodo di pagamento e il numero di posti.",
  nl: () =>
    'Iemand heeft een uitnodiging voor deze werkruimte geaccepteerd, maar er was geen ruimte meer op het '
    + 'betaalde abonnement en het in rekening brengen van de extra plek is mislukt, dus deze persoon is niet '
    + 'toegevoegd. De uitnodiging staat nog steeds open — diegene kan het opnieuw proberen zodra de '
    + 'geregistreerde betaalmethode is hersteld.\n\n'
    + 'Open de factuurpagina in de beheerinstellingen om de betaalmethode en het aantal plekken te zien.',
  'pt-BR': () =>
    'Alguém aceitou um convite para este espaço de trabalho, mas não havia mais espaço no plano pago e a '
    + 'cobrança do assento extra falhou, então essa pessoa não foi adicionada. O convite dela ainda está '
    + 'pendente — ela pode tentar novamente assim que a forma de pagamento cadastrada for corrigida.\n\n'
    + 'Abra a página de cobrança nas configurações de administração para ver a forma de pagamento e o número de assentos.',
  ru: () =>
    'Кто-то принял приглашение в это рабочее пространство, но на платном тарифе не осталось места, а '
    + 'попытка списать плату за дополнительное место не удалась, поэтому участник не был добавлен. Его '
    + 'приглашение по-прежнему ожидает подтверждения — он сможет попробовать снова после исправления '
    + 'способа оплаты.\n\n'
    + 'Откройте страницу оплаты в настройках администратора, чтобы увидеть способ оплаты и количество мест.',
  uk: () =>
    'Хтось прийняв запрошення до цього робочого простору, але на платному тарифі не залишилося місця, а '
    + 'спроба списати плату за додаткове місце не вдалася, тому цього учасника не додано. Його запрошення '
    + 'досі очікує — він зможе спробувати ще раз після виправлення способу оплати.\n\n'
    + 'Відкрийте сторінку оплати в налаштуваннях адміністратора, щоб побачити спосіб оплати та кількість місць.',
  'zh-Hans': () =>
    '有人接受了此工作区的邀请，但付费计划已无空位，追加席位的扣费也失败了，因此未能将其加入。'
    + '该邀请仍处于待处理状态——修复所记录的付款方式后即可重新尝试。\n\n'
    + '请在管理设置中打开账单页面，查看付款方式和当前席位数。',
  ko: () =>
    '누군가 이 워크스페이스의 초대를 수락했지만 유료 플랜에 남은 좌석이 없었고 추가 좌석에 대한 결제도 '
    + '실패하여 추가되지 않았습니다. 초대는 여전히 보류 중입니다 — 등록된 결제 수단을 수정하면 다시 시도할 '
    + '수 있습니다.\n\n'
    + '관리 설정의 결제 페이지에서 결제 수단과 좌석 수를 확인해 주세요.',
})

// A join through the invite link was refused because no paid seat was free (the link never buys a
// seat). No payload. The count is on the members screen.
export const inviteLinkSeatFullAdminSubject = byLang<[]>({
  en: () => 'Someone could not join through the invite link: no seats are free',
  ja: () => '空いている席がないため、招待リンクから参加できなかった人がいます',
  de: () => 'Jemand konnte nicht über den Einladungslink beitreten: keine Plätze frei',
  fr: () => "Quelqu'un n'a pas pu rejoindre via le lien d'invitation : aucune place libre",
  es: () => 'Alguien no pudo unirse con el enlace de invitación: no quedan plazas libres',
  it: () => "Qualcuno non è riuscito a unirsi tramite il link d'invito: nessun posto libero",
  nl: () => 'Iemand kon niet lid worden via de uitnodigingslink: geen plekken vrij',
  'pt-BR': () => 'Alguém não conseguiu entrar pelo link de convite: não há assentos livres',
  ru: () => 'Кто-то не смог присоединиться по ссылке-приглашению: нет свободных мест',
  uk: () => 'Хтось не зміг приєднатися за посиланням-запрошенням: немає вільних місць',
  'zh-Hans': () => '有人无法通过邀请链接加入：没有空余席位',
  ko: () => '빈 좌석이 없어 초대 링크로 참여하지 못한 사람이 있습니다',
})
export const inviteLinkSeatFullAdminBody = byLang<[]>({
  en: () =>
    'Someone signed in through this workspace\'s invite link, but every paid seat is taken, so they were not '
    + 'added. No seat was bought and nothing was charged — the invite link never adds seats on its own.\n\n'
    + 'To let them in, add seats on the billing page or remove a member who no longer needs access, then ask '
    + 'them to open the link again. The members page shows how many joins were refused. You get this notice at '
    + 'most once a day per link.',
  ja: () =>
    'このワークスペースの招待リンクからサインインした人がいましたが、有料プランの席がすべて埋まっていたため、'
    + 'メンバーに追加しませんでした。招待リンクが自動で席を買い足すことはないので、席の購入も請求も発生していません。\n\n'
    + '参加してもらうには、請求ページで席を増やすか、もう使っていないメンバーを外してから、もう一度リンクを開いてもらってください。'
    + '参加できなかった回数はメンバー画面で確認できます。この通知は、1 つのリンクにつき 1 日 1 回までです。',
  de: () =>
    'Jemand hat sich über den Einladungslink dieses Arbeitsbereichs angemeldet, aber alle bezahlten Plätze sind '
    + 'belegt, deshalb wurde die Person nicht hinzugefügt. Es wurde kein Platz gekauft und nichts berechnet — der '
    + 'Einladungslink fügt nie selbst Plätze hinzu.\n\n'
    + 'Um die Person aufzunehmen, fügen Sie auf der Abrechnungsseite Plätze hinzu oder entfernen ein Mitglied, das '
    + 'keinen Zugang mehr braucht, und bitten Sie sie dann, den Link erneut zu öffnen. Die Mitgliederseite zeigt, '
    + 'wie viele Beitritte abgelehnt wurden. Diese Nachricht kommt höchstens einmal pro Tag und Link.',
  fr: () =>
    "Quelqu'un s'est connecté via le lien d'invitation de cet espace de travail, mais toutes les places payantes "
    + "sont occupées, cette personne n'a donc pas été ajoutée. Aucune place n'a été achetée et rien n'a été "
    + "facturé — le lien d'invitation n'ajoute jamais de places de lui-même.\n\n"
    + 'Pour la faire entrer, ajoutez des places sur la page de facturation ou retirez un membre qui n’a plus besoin '
    + "d'accès, puis demandez-lui de rouvrir le lien. La page des membres indique combien d'arrivées ont été "
    + 'refusées. Vous recevez cet avis au plus une fois par jour et par lien.',
  es: () =>
    'Alguien inició sesión con el enlace de invitación de este espacio de trabajo, pero todas las plazas de pago '
    + 'están ocupadas, así que no se le añadió. No se compró ninguna plaza ni se cobró nada: el enlace de '
    + 'invitación nunca añade plazas por sí solo.\n\n'
    + 'Para que pueda entrar, añade plazas en la página de facturación o quita a un miembro que ya no necesite '
    + 'acceso, y pídele que vuelva a abrir el enlace. La página de miembros muestra cuántas entradas se '
    + 'rechazaron. Recibirás este aviso como máximo una vez al día por enlace.',
  it: () =>
    "Qualcuno ha effettuato l'accesso tramite il link d'invito di questo spazio di lavoro, ma tutti i posti a "
    + 'pagamento sono occupati, quindi non è stato aggiunto. Nessun posto è stato acquistato e non è stato '
    + "addebitato nulla: il link d'invito non aggiunge mai posti da solo.\n\n"
    + 'Per farlo entrare, aggiungi posti nella pagina di fatturazione o rimuovi un membro che non ha più bisogno '
    + "di accesso, poi chiedigli di riaprire il link. La pagina dei membri mostra quanti ingressi sono stati "
    + 'rifiutati. Ricevi questo avviso al massimo una volta al giorno per link.',
  nl: () =>
    'Iemand heeft zich aangemeld via de uitnodigingslink van deze werkruimte, maar alle betaalde plekken zijn '
    + 'bezet, dus diegene is niet toegevoegd. Er is geen plek gekocht en niets in rekening gebracht — de '
    + 'uitnodigingslink voegt nooit zelf plekken toe.\n\n'
    + 'Voeg op de factuurpagina plekken toe of verwijder een lid dat geen toegang meer nodig heeft, en vraag '
    + 'diegene daarna de link opnieuw te openen. De ledenpagina laat zien hoeveel aanmeldingen zijn geweigerd. '
    + 'Je krijgt dit bericht hoogstens één keer per dag per link.',
  'pt-BR': () =>
    'Alguém entrou pelo link de convite deste espaço de trabalho, mas todos os assentos pagos estão ocupados, '
    + 'então essa pessoa não foi adicionada. Nenhum assento foi comprado e nada foi cobrado — o link de convite '
    + 'nunca adiciona assentos por conta própria.\n\n'
    + 'Para deixá-la entrar, adicione assentos na página de cobrança ou remova um membro que não precisa mais de '
    + 'acesso e peça que ela abra o link de novo. A página de membros mostra quantas entradas foram recusadas. '
    + 'Você recebe este aviso no máximo uma vez por dia por link.',
  ru: () =>
    'Кто-то вошёл по ссылке-приглашению этого рабочего пространства, но все платные места заняты, поэтому '
    + 'участник не был добавлен. Место не покупалось, и ничего не было списано — ссылка-приглашение никогда '
    + 'не добавляет места сама.\n\n'
    + 'Чтобы впустить его, добавьте места на странице оплаты или удалите участника, которому доступ больше не '
    + 'нужен, а затем попросите открыть ссылку снова. На странице участников видно, сколько присоединений '
    + 'отклонено. Это уведомление приходит не чаще раза в день для одной ссылки.',
  uk: () =>
    'Хтось увійшов за посиланням-запрошенням цього робочого простору, але всі платні місця зайняті, тому '
    + 'учасника не додано. Місце не купувалося, і нічого не списано — посилання-запрошення ніколи не додає '
    + 'місця саме.\n\n'
    + 'Щоб впустити його, додайте місця на сторінці оплати або видаліть учасника, якому доступ більше не '
    + 'потрібен, а потім попросіть відкрити посилання знову. На сторінці учасників видно, скільки приєднань '
    + 'відхилено. Це сповіщення надходить не частіше одного разу на день для одного посилання.',
  'zh-Hans': () =>
    '有人通过此工作区的邀请链接登录，但所有付费席位均已占满，因此未将其加入。没有购买席位，也没有产生任何费用——'
    + '邀请链接从不自行增加席位。\n\n'
    + '如需让其加入，请在账单页面增加席位，或移除不再需要访问权限的成员，然后请对方重新打开链接。'
    + '成员页面会显示被拒绝的加入次数。每个链接每天最多发送一次此通知。',
  ko: () =>
    '누군가 이 워크스페이스의 초대 링크로 로그인했지만 유료 좌석이 모두 차 있어 추가되지 않았습니다. 좌석을 '
    + '구매하지 않았고 청구된 금액도 없습니다 — 초대 링크는 스스로 좌석을 늘리지 않습니다.\n\n'
    + '참여시키려면 결제 페이지에서 좌석을 늘리거나 더 이상 접근이 필요 없는 멤버를 내보낸 뒤, 링크를 다시 '
    + '열어 달라고 요청하세요. 거절된 참여 횟수는 멤버 페이지에서 볼 수 있습니다. 이 알림은 링크당 하루 '
    + '최대 한 번 발송됩니다.',
})

// Invite-link join requests (approval on).
export const inviteLinkRequestAdminSubject = byLang<[]>({
  en: () => "Join requests are waiting for your approval",
  ja: () => "参加リクエストが承認を待っています",
  de: () => "Beitrittsanfragen warten auf Ihre Genehmigung",
  fr: () => "Des demandes d'adhésion attendent votre approbation",
  es: () => "Hay solicitudes de unión esperando tu aprobación",
  it: () => "Ci sono richieste di adesione in attesa della tua approvazione",
  nl: () => "Toetredingsverzoeken wachten op je goedkeuring",
  'pt-BR': () => "Há pedidos de ingresso aguardando sua aprovação",
  ru: () => "Запросы на присоединение ждут вашего одобрения",
  uk: () => "Запити на долучення чекають на ваше схвалення",
  'zh-Hans': () => "有加入申请等待你批准",
  ko: () => "참여 요청이 승인을 기다리고 있습니다",
})
export const inviteLinkRequestAdminBody = byLang<[]>({
  en: () => "Someone asked to join this workspace through its invite link, which requires an administrator's approval. They are not a member until an administrator approves the request on the members page, and nothing has been charged. Requests that nobody decides lapse after 30 days. You get this notice at most once a day per link.",
  ja: () => "招待リンクから、このワークスペースへの参加リクエストが届いています。このリンクは管理者の承認が必要な設定のため、管理者がメンバー画面で承認するまで、相手はメンバーになりません。料金も発生していません。30 日のあいだ承認も却下もされなかったリクエストは、期限切れになります。この通知は、1 つのリンクにつき 1 日 1 回までです。",
  de: () => "Jemand hat über den Einladungslink um Beitritt zu diesem Arbeitsbereich gebeten. Der Link erfordert die Genehmigung eines Administrators. Die Person ist erst Mitglied, wenn ein Administrator die Anfrage auf der Mitgliederseite genehmigt, und es ist nichts berechnet worden. Anfragen, über die niemand entscheidet, verfallen nach 30 Tagen. Diese Benachrichtigung erhalten Sie pro Link höchstens einmal am Tag.",
  fr: () => "Quelqu'un a demandé à rejoindre cet espace de travail via son lien d'invitation, qui exige l'approbation d'un administrateur. La personne n'est membre qu'une fois la demande approuvée par un administrateur sur la page Membres, et rien n'a été facturé. Les demandes sur lesquelles personne ne statue expirent au bout de 30 jours. Vous recevez cet avis au plus une fois par jour et par lien.",
  es: () => "Alguien pidió unirse a este espacio de trabajo mediante su enlace de invitación, que requiere la aprobación de un administrador. No es miembro hasta que un administrador apruebe la solicitud en la página de miembros, y no se ha cobrado nada. Las solicitudes que nadie resuelve caducan a los 30 días. Recibes este aviso como máximo una vez al día por enlace.",
  it: () => "Qualcuno ha chiesto di entrare in questo spazio di lavoro tramite il link di invito, che richiede l'approvazione di un amministratore. Non è un membro finché un amministratore non approva la richiesta nella pagina dei membri, e non è stato addebitato nulla. Le richieste su cui nessuno decide scadono dopo 30 giorni. Ricevi questo avviso al massimo una volta al giorno per link.",
  nl: () => "Iemand heeft via de uitnodigingslink gevraagd om toe te treden tot deze werkruimte. Daarvoor is goedkeuring van een beheerder nodig. De persoon is pas lid als een beheerder het verzoek goedkeurt op de ledenpagina, en er is niets in rekening gebracht. Verzoeken waarover niemand beslist, verlopen na 30 dagen. Je krijgt deze melding maximaal één keer per dag per link.",
  'pt-BR': () => "Alguém pediu para ingressar neste espaço de trabalho pelo link de convite, que exige a aprovação de um administrador. A pessoa só é membro depois que um administrador aprovar o pedido na página de membros, e nada foi cobrado. Pedidos que ninguém decide expiram em 30 dias. Você recebe este aviso no máximo uma vez por dia por link.",
  ru: () => "Кто-то попросил присоединиться к этому рабочему пространству по ссылке-приглашению, для которой нужно одобрение администратора. Участником он станет, только когда администратор одобрит запрос на странице участников; плата не списывалась. Запросы, по которым никто не принял решение, истекают через 30 дней. Это уведомление приходит не чаще раза в день для каждой ссылки.",
  uk: () => "Хтось попросив долучитися до цього робочого простору за посиланням-запрошенням, для якого потрібне схвалення адміністратора. Учасником він стане, лише коли адміністратор схвалить запит на сторінці учасників; плату не знімали. Запити, щодо яких ніхто не ухвалив рішення, спливають через 30 днів. Це сповіщення надходить не частіше ніж раз на день для кожного посилання.",
  'zh-Hans': () => "有人通过邀请链接申请加入此工作区，该链接需要管理员批准。在管理员于成员页面批准申请之前，对方不是成员，也没有产生任何费用。无人处理的申请会在 30 天后失效。每个链接每天最多向你发送一次此通知。",
  ko: () => "누군가 초대 링크로 이 워크스페이스에 참여를 요청했습니다. 이 링크는 관리자의 승인이 필요합니다. 관리자가 구성원 페이지에서 요청을 승인하기 전까지는 구성원이 아니며, 요금도 청구되지 않았습니다. 아무도 결정하지 않은 요청은 30일 후 만료됩니다. 이 알림은 링크당 하루에 한 번까지만 받으실 수 있습니다.",
})
export const inviteLinkRequestAdminButton = byLang<[]>({
  en: () => "Review requests",
  ja: () => "リクエストを確認",
  de: () => "Anfragen prüfen",
  fr: () => "Examiner les demandes",
  es: () => "Revisar solicitudes",
  it: () => "Esamina le richieste",
  nl: () => "Verzoeken bekijken",
  'pt-BR': () => "Analisar pedidos",
  ru: () => "Просмотреть запросы",
  uk: () => "Переглянути запити",
  'zh-Hans': () => "查看申请",
  ko: () => "요청 확인",
})
export const inviteLinkRequestApprovedSubject = byLang<[]>({
  en: () => "Your request to join was approved",
  ja: () => "参加リクエストが承認されました",
  de: () => "Ihre Beitrittsanfrage wurde genehmigt",
  fr: () => "Votre demande d'adhésion a été approuvée",
  es: () => "Tu solicitud para unirte fue aprobada",
  it: () => "La tua richiesta di adesione è stata approvata",
  nl: () => "Je verzoek om toe te treden is goedgekeurd",
  'pt-BR': () => "Seu pedido para ingressar foi aprovado",
  ru: () => "Ваш запрос на присоединение одобрен",
  uk: () => "Ваш запит на долучення схвалено",
  'zh-Hans': () => "你的加入申请已获批准",
  ko: () => "참여 요청이 승인되었습니다",
})
export const inviteLinkRequestApprovedBody = byLang<[]>({
  en: () => "An administrator approved your request to join this workspace. You are now a member. Sign in with the same account, or the same email address and password, that you used when you asked.",
  ja: () => "管理者が、このワークスペースへの参加リクエストを承認しました。あなたはメンバーになりました。リクエストしたときと同じアカウント、または同じメールアドレスとパスワードでサインインしてください。",
  de: () => "Ein Administrator hat Ihre Beitrittsanfrage für diesen Arbeitsbereich genehmigt. Sie sind jetzt Mitglied. Melden Sie sich mit demselben Konto oder derselben E-Mail-Adresse und demselben Passwort an wie bei Ihrer Anfrage.",
  fr: () => "Un administrateur a approuvé votre demande d'adhésion à cet espace de travail. Vous en êtes maintenant membre. Connectez-vous avec le même compte, ou la même adresse e-mail et le même mot de passe, que lors de votre demande.",
  es: () => "Un administrador aprobó tu solicitud para unirte a este espacio de trabajo. Ya eres miembro. Inicia sesión con la misma cuenta, o con el mismo correo y contraseña, que usaste al solicitarlo.",
  it: () => "Un amministratore ha approvato la tua richiesta di entrare in questo spazio di lavoro. Ora sei un membro. Accedi con lo stesso account, o con la stessa email e password, che hai usato nella richiesta.",
  nl: () => "Een beheerder heeft je verzoek om toe te treden tot deze werkruimte goedgekeurd. Je bent nu lid. Log in met hetzelfde account, of hetzelfde e-mailadres en wachtwoord, als waarmee je het verzoek deed.",
  'pt-BR': () => "Um administrador aprovou seu pedido para ingressar neste espaço de trabalho. Você agora é membro. Entre com a mesma conta, ou com o mesmo e-mail e senha, que usou ao fazer o pedido.",
  ru: () => "Администратор одобрил ваш запрос на присоединение к этому рабочему пространству. Теперь вы участник. Войдите с той же учётной записью или с тем же адресом электронной почты и паролем, которые использовали при запросе.",
  uk: () => "Адміністратор схвалив ваш запит на долучення до цього робочого простору. Тепер ви учасник. Увійдіть із тим самим обліковим записом або з тією самою адресою електронної пошти й паролем, які використовували під час запиту.",
  'zh-Hans': () => "管理员已批准你加入此工作区的申请。你现在是成员了。请使用申请时的同一账号，或同一邮箱地址和密码登录。",
  ko: () => "관리자가 이 워크스페이스에 대한 참여 요청을 승인했습니다. 이제 구성원입니다. 요청할 때 사용한 계정, 또는 같은 이메일 주소와 비밀번호로 로그인하세요.",
})
export const inviteLinkRequestApprovedButton = byLang<[]>({
  en: () => "Sign in",
  ja: () => "サインイン",
  de: () => "Anmelden",
  fr: () => "Se connecter",
  es: () => "Iniciar sesión",
  it: () => "Accedi",
  nl: () => "Inloggen",
  'pt-BR': () => "Entrar",
  ru: () => "Войти",
  uk: () => "Увійти",
  'zh-Hans': () => "登录",
  ko: () => "로그인",
})
export const inviteLinkRequestDeniedSubject = byLang<[]>({
  en: () => "Your request to join was declined",
  ja: () => "参加リクエストは承認されませんでした",
  de: () => "Ihre Beitrittsanfrage wurde abgelehnt",
  fr: () => "Votre demande d'adhésion a été refusée",
  es: () => "Tu solicitud para unirte fue rechazada",
  it: () => "La tua richiesta di adesione è stata rifiutata",
  nl: () => "Je verzoek om toe te treden is afgewezen",
  'pt-BR': () => "Seu pedido para ingressar foi recusado",
  ru: () => "Ваш запрос на присоединение отклонён",
  uk: () => "Ваш запит на долучення відхилено",
  'zh-Hans': () => "你的加入申请被拒绝",
  ko: () => "참여 요청이 거절되었습니다",
})
export const inviteLinkRequestDeniedBody = byLang<[]>({
  en: () => "An administrator declined your request to join this workspace through its invite link. You were not added, and no account was created for you there. If you think this is a mistake, contact the person who shared the link.",
  ja: () => "管理者が、招待リンクからのこのワークスペースへの参加リクエストを承認しませんでした。あなたはメンバーに追加されておらず、このワークスペースにアカウントも作られていません。間違いだと思う場合は、リンクを共有した人に連絡してください。",
  de: () => "Ein Administrator hat Ihre Beitrittsanfrage für diesen Arbeitsbereich über den Einladungslink abgelehnt. Sie wurden nicht hinzugefügt, und es wurde dort kein Konto für Sie erstellt. Falls Sie das für einen Fehler halten, wenden Sie sich an die Person, die den Link geteilt hat.",
  fr: () => "Un administrateur a refusé votre demande d'adhésion à cet espace de travail via son lien d'invitation. Vous n'avez pas été ajouté et aucun compte n'a été créé pour vous. Si vous pensez qu'il s'agit d'une erreur, contactez la personne qui a partagé le lien.",
  es: () => "Un administrador rechazó tu solicitud para unirte a este espacio de trabajo mediante su enlace de invitación. No se te añadió y no se creó ninguna cuenta para ti allí. Si crees que es un error, contacta con quien compartió el enlace.",
  it: () => "Un amministratore ha rifiutato la tua richiesta di entrare in questo spazio di lavoro tramite il link di invito. Non sei stato aggiunto e lì non è stato creato alcun account per te. Se pensi che sia un errore, contatta la persona che ha condiviso il link.",
  nl: () => "Een beheerder heeft je verzoek om via de uitnodigingslink toe te treden tot deze werkruimte afgewezen. Je bent niet toegevoegd en er is daar geen account voor je aangemaakt. Denk je dat dit een vergissing is, neem dan contact op met degene die de link heeft gedeeld.",
  'pt-BR': () => "Um administrador recusou seu pedido para ingressar neste espaço de trabalho pelo link de convite. Você não foi adicionado e nenhuma conta foi criada para você lá. Se acha que é um engano, fale com quem compartilhou o link.",
  ru: () => "Администратор отклонил ваш запрос на присоединение к этому рабочему пространству по ссылке-приглашению. Вас не добавили, и учётная запись для вас там не создавалась. Если считаете, что это ошибка, свяжитесь с тем, кто поделился ссылкой.",
  uk: () => "Адміністратор відхилив ваш запит на долучення до цього робочого простору за посиланням-запрошенням. Вас не додано, і облікового запису для вас там не створювали. Якщо вважаєте, що це помилка, зверніться до того, хто поділився посиланням.",
  'zh-Hans': () => "管理员拒绝了你通过邀请链接加入此工作区的申请。你没有被添加，也没有在该工作区创建账号。如果你认为这是误操作，请联系分享链接的人。",
  ko: () => "관리자가 초대 링크를 통한 이 워크스페이스 참여 요청을 거절했습니다. 추가되지 않았으며, 해당 워크스페이스에 계정도 만들어지지 않았습니다. 잘못된 것 같다면 링크를 공유한 사람에게 문의하세요.",
})

// Account deletion requested. The date is when the hard delete may run; "Keep my account" on the
// sign-in interstitial cancels it.
export const accountDeletionScheduledSubject = byLang<[]>({
  en: () => 'Your account is scheduled for deletion',
  ja: () => 'アカウントの削除を受け付けました',
  de: () => 'Ihr Konto wird gelöscht',
  fr: () => 'La suppression de votre compte est programmée',
  es: () => 'La eliminación de tu cuenta está programada',
  it: () => "L'eliminazione del tuo account è programmata",
  nl: () => 'Je account wordt verwijderd',
  'pt-BR': () => 'A exclusão da sua conta foi agendada',
  ru: () => 'Удаление вашей учётной записи запланировано',
  uk: () => 'Видалення вашого облікового запису заплановано',
  'zh-Hans': () => '你的账户已安排删除',
  ko: () => '계정 삭제가 예약되었습니다',
})
export const accountDeletionScheduledBody = byLang<[string]>({
  en: (date) =>
    `You asked for your account in this workspace to be deleted. It will be deleted on ${date}. You have been signed out everywhere, and your API keys no longer work.\n\n`
    + 'Changed your mind? Sign in again before that date and choose "Keep my account". Nothing is deleted until then.\n\n'
    + 'After the deletion, what you wrote in shared spaces stays in the workspace, shown as written by a deleted user. Your personal space and unpublished drafts are deleted. Copies in backups are gone 14 days later.',
  ja: (date) =>
    `このワークスペースのアカウント削除のお申し込みを受け付けました。アカウントは ${date} に削除されます。すべての端末からサインアウトし、API キーも無効にしました。\n\n`
    + '削除を取りやめる場合は、その日までにもう一度サインインして「アカウントを残す」を選んでください。それまでは何も削除されません。\n\n'
    + '削除後も、共有スペースに書いた内容はワークスペースに残り、作成者は「削除されたユーザー」と表示されます。マイスペースと未公開の下書きは削除されます。バックアップに残る複製も、その 14 日後には消去されます。',
  de: (date) =>
    `Sie haben die Löschung Ihres Kontos in diesem Arbeitsbereich beantragt. Es wird am ${date} gelöscht. Sie wurden überall abgemeldet, und Ihre API-Schlüssel funktionieren nicht mehr.\n\n`
    + 'Doch anders entschieden? Melden Sie sich vor diesem Datum erneut an und wählen Sie „Konto behalten“. Bis dahin wird nichts gelöscht.\n\n'
    + 'Nach der Löschung bleibt, was Sie in gemeinsamen Bereichen geschrieben haben, im Arbeitsbereich und wird einem gelöschten Benutzer zugeschrieben. Ihr persönlicher Bereich und unveröffentlichte Entwürfe werden gelöscht. Kopien in Sicherungen sind 14 Tage später verschwunden.',
  fr: (date) =>
    `Vous avez demandé la suppression de votre compte dans cet espace de travail. Il sera supprimé le ${date}. Vous avez été déconnecté partout et vos clés d'API ne fonctionnent plus.\n\n`
    + "Vous avez changé d'avis ? Reconnectez-vous avant cette date et choisissez « Conserver mon compte ». Rien n'est supprimé d'ici là.\n\n"
    + "Après la suppression, ce que vous avez écrit dans les espaces partagés reste dans l'espace de travail, attribué à un utilisateur supprimé. Votre espace personnel et vos brouillons non publiés sont supprimés. Les copies dans les sauvegardes disparaissent 14 jours plus tard.",
  es: (date) =>
    `Pediste que se elimine tu cuenta en este espacio de trabajo. Se eliminará el ${date}. Se cerraron todas tus sesiones y tus claves de API ya no funcionan.\n\n`
    + '¿Cambiaste de opinión? Vuelve a iniciar sesión antes de esa fecha y elige «Conservar mi cuenta». Hasta entonces no se elimina nada.\n\n'
    + 'Tras la eliminación, lo que escribiste en espacios compartidos permanece en el espacio de trabajo, atribuido a un usuario eliminado. Tu espacio personal y tus borradores no publicados se eliminan. Las copias de seguridad desaparecen 14 días después.',
  it: (date) =>
    `Hai chiesto di eliminare il tuo account in quest'area di lavoro. Verrà eliminato il ${date}. Sei stato disconnesso ovunque e le tue chiavi API non funzionano più.\n\n`
    + 'Hai cambiato idea? Accedi di nuovo prima di quella data e scegli «Mantieni il mio account». Fino ad allora non viene eliminato nulla.\n\n'
    + "Dopo l'eliminazione, ciò che hai scritto negli spazi condivisi resta nell'area di lavoro, attribuito a un utente eliminato. Il tuo spazio personale e le bozze non pubblicate vengono eliminati. Le copie nei backup scompaiono 14 giorni dopo.",
  nl: (date) =>
    `Je hebt gevraagd je account in deze werkruimte te verwijderen. Het wordt verwijderd op ${date}. Je bent overal afgemeld en je API-sleutels werken niet meer.\n\n`
    + 'Toch van gedachten veranderd? Log vóór die datum opnieuw in en kies „Mijn account behouden”. Tot dan wordt er niets verwijderd.\n\n'
    + 'Na de verwijdering blijft wat je in gedeelde ruimtes schreef in de werkruimte staan, toegeschreven aan een verwijderde gebruiker. Je persoonlijke ruimte en ongepubliceerde concepten worden verwijderd. Kopieën in back-ups zijn 14 dagen later weg.',
  'pt-BR': (date) =>
    `Você pediu a exclusão da sua conta neste espaço de trabalho. Ela será excluída em ${date}. Você foi desconectado de todos os lugares e suas chaves de API deixaram de funcionar.\n\n`
    + 'Mudou de ideia? Entre novamente antes dessa data e escolha “Manter minha conta”. Nada é excluído até lá.\n\n'
    + 'Após a exclusão, o que você escreveu em espaços compartilhados permanece no espaço de trabalho, atribuído a um usuário excluído. Seu espaço pessoal e rascunhos não publicados são excluídos. As cópias em backups desaparecem 14 dias depois.',
  ru: (date) =>
    `Вы попросили удалить вашу учётную запись в этом рабочем пространстве. Она будет удалена ${date}. Вы вышли из системы на всех устройствах, а ваши API-ключи больше не работают.\n\n`
    + 'Передумали? Войдите снова до этой даты и выберите «Сохранить учётную запись». До тех пор ничего не удаляется.\n\n'
    + 'После удаления написанное вами в общих пространствах останется в рабочем пространстве и будет указано как написанное удалённым пользователем. Ваше личное пространство и неопубликованные черновики удаляются. Копии в резервных копиях исчезнут через 14 дней.',
  uk: (date) =>
    `Ви попросили видалити ваш обліковий запис у цьому робочому просторі. Його буде видалено ${date}. Ви вийшли з системи на всіх пристроях, а ваші API-ключі більше не працюють.\n\n`
    + 'Передумали? Увійдіть знову до цієї дати й виберіть «Зберегти обліковий запис». До того часу нічого не видаляється.\n\n'
    + 'Після видалення написане вами в спільних просторах залишиться в робочому просторі й буде позначене як написане видаленим користувачем. Ваш особистий простір і неопубліковані чернетки видаляються. Копії в резервних копіях зникнуть через 14 днів.',
  'zh-Hans': (date) =>
    `你已申请删除你在此工作区的账户。账户将于 ${date} 删除。你已在所有设备上退出登录，你的 API 密钥也已失效。\n\n`
    + '改变主意了？请在该日期之前重新登录并选择“保留我的账户”。在此之前不会删除任何内容。\n\n'
    + '删除后，你在共享空间中写下的内容仍保留在工作区中，作者显示为“已删除的用户”。你的个人空间和未发布的草稿将被删除。备份中的副本会在 14 天后消失。',
  ko: (date) =>
    `이 워크스페이스의 계정 삭제를 요청하셨습니다. 계정은 ${date}에 삭제됩니다. 모든 기기에서 로그아웃되었으며 API 키도 더 이상 작동하지 않습니다.\n\n`
    + '마음이 바뀌셨나요? 그 날짜 전에 다시 로그인하여 "계정 유지"를 선택하세요. 그때까지는 아무것도 삭제되지 않습니다.\n\n'
    + '삭제 후에도 공유 공간에 작성한 내용은 워크스페이스에 남으며 작성자는 삭제된 사용자로 표시됩니다. 개인 스페이스와 게시되지 않은 초안은 삭제됩니다. 백업에 남은 사본은 14일 후에 사라집니다.',
})

// Confirmation link for account deletion when the member has no password, TOTP or passkey
// (routes/account-deletion.ts). Sent directly because the link carries a token.
export const accountDeletionLinkSubject = byLang<[string]>({
  en: (product) => `Confirm the deletion of your ${product} account`,
  ja: (product) => `${product} のアカウント削除の確認`,
  de: (product) => `Bestätigen Sie die Löschung Ihres ${product}-Kontos`,
  fr: (product) => `Confirmez la suppression de votre compte ${product}`,
  es: (product) => `Confirma la eliminación de tu cuenta de ${product}`,
  it: (product) => `Conferma l'eliminazione del tuo account ${product}`,
  nl: (product) => `Bevestig het verwijderen van je ${product}-account`,
  'pt-BR': (product) => `Confirme a exclusão da sua conta do ${product}`,
  ru: (product) => `Подтвердите удаление учётной записи ${product}`,
  uk: (product) => `Підтвердьте видалення облікового запису ${product}`,
  'zh-Hans': (product) => `确认删除你的 ${product} 账户`,
  ko: (product) => `${product} 계정 삭제 확인`,
})
export const accountDeletionLinkIntro = byLang<[]>({
  en: () => 'You asked to delete your account in this workspace. To confirm that it is you, open the link below in the browser where you are signed in.',
  ja: () => 'このワークスペースで、アカウント削除のお申し込みがありました。確認のため、サインインしているブラウザで下のリンクを開いてください。',
  de: () => 'Sie haben die Löschung Ihres Kontos in diesem Arbeitsbereich beantragt. Um zu bestätigen, dass Sie es sind, öffnen Sie den Link unten in dem Browser, in dem Sie angemeldet sind.',
  fr: () => "Vous avez demandé la suppression de votre compte dans cet espace de travail. Pour confirmer que c'est bien vous, ouvrez le lien ci-dessous dans le navigateur où vous êtes connecté.",
  es: () => 'Pediste eliminar tu cuenta en este espacio de trabajo. Para confirmar que eres tú, abre el enlace de abajo en el navegador donde iniciaste sesión.',
  it: () => "Hai chiesto di eliminare il tuo account in quest'area di lavoro. Per confermare che sei tu, apri il link qui sotto nel browser in cui hai effettuato l'accesso.",
  nl: () => 'Je hebt gevraagd je account in deze werkruimte te verwijderen. Open de link hieronder in de browser waarin je bent ingelogd om te bevestigen dat jij het bent.',
  'pt-BR': () => 'Você pediu a exclusão da sua conta neste espaço de trabalho. Para confirmar que é você, abra o link abaixo no navegador em que você está conectado.',
  ru: () => 'Вы попросили удалить вашу учётную запись в этом рабочем пространстве. Чтобы подтвердить, что это вы, откройте ссылку ниже в браузере, где вы вошли в систему.',
  uk: () => 'Ви попросили видалити ваш обліковий запис у цьому робочому просторі. Щоб підтвердити, що це ви, відкрийте посилання нижче в браузері, де ви ввійшли в систему.',
  'zh-Hans': () => '你申请删除你在此工作区的账户。为确认是你本人，请在已登录的浏览器中打开下面的链接。',
  ko: () => '이 워크스페이스의 계정 삭제를 요청하셨습니다. 본인임을 확인하려면 로그인한 브라우저에서 아래 링크를 열어 주세요.',
})
export const accountDeletionLinkLabel = byLang<[]>({
  en: () => 'Confirm the account deletion',
  ja: () => 'アカウントの削除を確認する',
  de: () => 'Kontolöschung bestätigen',
  fr: () => 'Confirmer la suppression du compte',
  es: () => 'Confirmar la eliminación de la cuenta',
  it: () => "Conferma l'eliminazione dell'account",
  nl: () => 'Verwijderen van account bevestigen',
  'pt-BR': () => 'Confirmar a exclusão da conta',
  ru: () => 'Подтвердить удаление учётной записи',
  uk: () => 'Підтвердити видалення облікового запису',
  'zh-Hans': () => '确认删除账户',
  ko: () => '계정 삭제 확인',
})
export const accountDeletionLinkHint = byLang<[number]>({
  en: (minutes) => `The link works once, for ${minutes} minutes.`,
  ja: (minutes) => `リンクを使えるのは 1 回だけで、有効期限は ${minutes} 分です。`,
  de: (minutes) => `Der Link funktioniert einmal und ${minutes} Minuten lang.`,
  fr: (minutes) => `Le lien ne fonctionne qu'une fois, pendant ${minutes} minutes.`,
  es: (minutes) => `El enlace funciona una sola vez, durante ${minutes} minutos.`,
  it: (minutes) => `Il link funziona una sola volta, per ${minutes} minuti.`,
  nl: (minutes) => `De link werkt één keer, ${minutes} minuten lang.`,
  'pt-BR': (minutes) => `O link funciona uma única vez, por ${minutes} minutos.`,
  ru: (minutes) => `Ссылка срабатывает один раз и действует ${minutes} минут.`,
  uk: (minutes) => `Посилання спрацьовує один раз і діє ${minutes} хвилин.`,
  'zh-Hans': (minutes) => `链接只能使用一次，有效期为 ${minutes} 分钟。`,
  ko: (minutes) => `링크는 한 번만 사용할 수 있으며 ${minutes}분 동안 유효합니다.`,
})
export const accountDeletionLinkIgnore = byLang<[]>({
  en: () => 'If it was not you, do not open the link: someone else may be signed in to your account. Sign out everywhere. Nothing is deleted unless the link is opened.',
  ja: () => '心当たりがない場合は、リンクを開かないでください。ほかの誰かがこのアカウントにサインインしているおそれがあります。すべての端末からサインアウトしてください。リンクを開かない限り、何も削除されません。',
  de: () => 'Wenn Sie das nicht waren, öffnen Sie den Link nicht: Möglicherweise ist jemand anderes in Ihrem Konto angemeldet. Melden Sie sich überall ab. Ohne das Öffnen des Links wird nichts gelöscht.',
  fr: () => "Si ce n'était pas vous, n'ouvrez pas le lien : quelqu'un d'autre est peut-être connecté à votre compte. Déconnectez-vous partout. Rien n'est supprimé tant que le lien n'est pas ouvert.",
  es: () => 'Si no fuiste tú, no abras el enlace: puede que otra persona haya iniciado sesión en tu cuenta. Cierra todas tus sesiones. No se elimina nada a menos que se abra el enlace.',
  it: () => "Se non sei stato tu, non aprire il link: qualcun altro potrebbe aver effettuato l'accesso al tuo account. Esci ovunque. Non viene eliminato nulla se il link non viene aperto.",
  nl: () => 'Was jij dit niet, open de link dan niet: misschien is iemand anders in je account ingelogd. Meld je overal af. Er wordt niets verwijderd zolang de link niet wordt geopend.',
  'pt-BR': () => 'Se não foi você, não abra o link: outra pessoa pode estar conectada à sua conta. Saia de todos os lugares. Nada é excluído a menos que o link seja aberto.',
  ru: () => 'Если это были не вы, не открывайте ссылку: возможно, кто-то другой вошёл в вашу учётную запись. Выйдите из системы на всех устройствах. Пока ссылка не открыта, ничего не удаляется.',
  uk: () => 'Якщо це були не ви, не відкривайте посилання: можливо, хтось інший увійшов у ваш обліковий запис. Вийдіть із системи на всіх пристроях. Поки посилання не відкрито, нічого не видаляється.',
  'zh-Hans': () => '如果这不是你本人的操作，请不要打开链接：可能有其他人登录了你的账户。请在所有设备上退出登录。只要不打开链接，就不会删除任何内容。',
  ko: () => '본인이 요청하지 않았다면 링크를 열지 마세요. 다른 사람이 계정에 로그인했을 수 있습니다. 모든 기기에서 로그아웃하세요. 링크를 열지 않으면 아무것도 삭제되지 않습니다.',
})
// A guard failed when the hard delete re-checked it. The request stays. The job retries next day.
export const accountDeletionBlockedSubject = byLang<[]>({
  en: () => 'Your account could not be deleted yet',
  ja: () => 'アカウントをまだ削除できません',
  de: () => 'Ihr Konto konnte noch nicht gelöscht werden',
  fr: () => "Votre compte n'a pas encore pu être supprimé",
  es: () => 'Aún no se pudo eliminar tu cuenta',
  it: () => 'Non è stato ancora possibile eliminare il tuo account',
  nl: () => 'Je account kon nog niet worden verwijderd',
  'pt-BR': () => 'Ainda não foi possível excluir sua conta',
  ru: () => 'Пока не удалось удалить вашу учётную запись',
  uk: () => 'Поки що не вдалося видалити ваш обліковий запис',
  'zh-Hans': () => '暂时无法删除你的账户',
  ko: () => '아직 계정을 삭제할 수 없습니다',
})
export const accountDeletionBlockedSoleAdminBody = byLang<[]>({
  en: () =>
    'Your account was due to be deleted, but you are the last administrator of this workspace and it still has other members. A workspace must always have an administrator.\n\n'
    + 'Sign in and make another member an administrator; the deletion then goes ahead at the next daily attempt. To keep your account instead, sign in and choose "Keep my account".',
  ja: () =>
    'アカウントの削除予定日になりましたが、ほかにメンバーがいて、このワークスペースの管理者はご自身だけのため、削除できませんでした。ワークスペースには常に管理者が必要です。\n\n'
    + 'サインインしてほかのメンバーを管理者にすると、次の再試行（毎日行います）で削除されます。アカウントを残す場合は、サインインして「アカウントを残す」を選んでください。',
  de: () =>
    'Ihr Konto sollte gelöscht werden, aber Sie sind die letzte Person mit Administrationsrechten in diesem Arbeitsbereich, der noch weitere Mitglieder hat. Ein Arbeitsbereich braucht immer eine Administration.\n\n'
    + 'Melden Sie sich an und geben Sie einem anderen Mitglied Administrationsrechte; die Löschung erfolgt dann beim nächsten täglichen Versuch. Um Ihr Konto zu behalten, melden Sie sich an und wählen Sie „Konto behalten“.',
  fr: () =>
    "Votre compte devait être supprimé, mais vous êtes le dernier administrateur de cet espace de travail, qui compte encore d'autres membres. Un espace de travail doit toujours avoir un administrateur.\n\n"
    + 'Connectez-vous et nommez un autre membre administrateur : la suppression aura lieu lors de la prochaine tentative quotidienne. Pour conserver votre compte, connectez-vous et choisissez « Conserver mon compte ».',
  es: () =>
    'Tu cuenta debía eliminarse, pero eres el último administrador de este espacio de trabajo y aún tiene otros miembros. Un espacio de trabajo siempre necesita un administrador.\n\n'
    + 'Inicia sesión y haz administrador a otro miembro; la eliminación se hará en el siguiente intento diario. Para conservar tu cuenta, inicia sesión y elige «Conservar mi cuenta».',
  it: () =>
    "Il tuo account doveva essere eliminato, ma sei l'ultimo amministratore di quest'area di lavoro, che ha ancora altri membri. Un'area di lavoro deve sempre avere un amministratore.\n\n"
    + "Accedi e nomina amministratore un altro membro: l'eliminazione avverrà al prossimo tentativo giornaliero. Per mantenere il tuo account, accedi e scegli «Mantieni il mio account».",
  nl: () =>
    'Je account zou worden verwijderd, maar je bent de laatste beheerder van deze werkruimte en er zijn nog andere leden. Een werkruimte moet altijd een beheerder hebben.\n\n'
    + 'Log in en maak een ander lid beheerder; de verwijdering gebeurt dan bij de volgende dagelijkse poging. Wil je je account houden, log dan in en kies „Mijn account behouden”.',
  'pt-BR': () =>
    'Sua conta seria excluída, mas você é o último administrador deste espaço de trabalho, que ainda tem outros membros. Um espaço de trabalho sempre precisa de um administrador.\n\n'
    + 'Entre e torne outro membro administrador; a exclusão acontecerá na próxima tentativa diária. Para manter sua conta, entre e escolha “Manter minha conta”.',
  ru: () =>
    'Вашу учётную запись должны были удалить, но вы последний администратор этого рабочего пространства, в котором есть и другие участники. У рабочего пространства всегда должен быть администратор.\n\n'
    + 'Войдите и назначьте администратором другого участника — удаление произойдёт при следующей ежедневной попытке. Чтобы сохранить учётную запись, войдите и выберите «Сохранить учётную запись».',
  uk: () =>
    'Ваш обліковий запис мали видалити, але ви останній адміністратор цього робочого простору, у якому є й інші учасники. Робочий простір завжди повинен мати адміністратора.\n\n'
    + 'Увійдіть і призначте адміністратором іншого учасника — видалення відбудеться під час наступної щоденної спроби. Щоб зберегти обліковий запис, увійдіть і виберіть «Зберегти обліковий запис».',
  'zh-Hans': () =>
    '你的账户已到删除日期，但你是此工作区的最后一位管理员，而工作区中还有其他成员。工作区必须始终有一位管理员。\n\n'
    + '请登录并将另一位成员设为管理员，删除将在下一次每日尝试时进行。如果想保留账户，请登录并选择“保留我的账户”。',
  ko: () =>
    '계정 삭제 예정일이 되었지만, 회원님은 다른 멤버가 남아 있는 이 워크스페이스의 마지막 관리자입니다. 워크스페이스에는 항상 관리자가 있어야 합니다.\n\n'
    + '로그인하여 다른 멤버를 관리자로 지정하면 다음 일일 재시도 때 삭제됩니다. 계정을 유지하려면 로그인하여 "계정 유지"를 선택하세요.',
})
// The same blocked hard delete, sent to the other admins. It names no one.
export const accountDeletionBlockedAdminBody = byLang<[]>({
  en: () =>
    'An administrator of this workspace asked for their account to be deleted, but they are the last active administrator and the workspace still has other members, so the deletion is waiting. A workspace must always have an administrator.\n\n'
    + 'To let it go ahead, make another member an administrator or restore a suspended administrator in the member settings. We try again every day.',
  ja: () =>
    'このワークスペースの管理者がアカウントの削除を申請しましたが、その方が最後の有効な管理者で、ほかにもメンバーがいるため、削除は保留されています。ワークスペースには常に管理者が必要です。\n\n'
    + '削除を進めるには、メンバー設定でほかのメンバーを管理者にするか、停止中の管理者を復帰させてください。毎日再試行します。',
  de: () =>
    'Eine Person mit Administrationsrechten in diesem Arbeitsbereich hat die Löschung ihres Kontos beantragt, ist aber die letzte aktive Administration, und der Arbeitsbereich hat noch weitere Mitglieder; die Löschung wartet daher. Ein Arbeitsbereich braucht immer eine Administration.\n\n'
    + 'Damit sie fortgesetzt werden kann, geben Sie in den Mitgliedereinstellungen einem anderen Mitglied Administrationsrechte oder stellen Sie eine gesperrte Administration wieder her. Wir versuchen es täglich erneut.',
  fr: () =>
    "Un administrateur de cet espace de travail a demandé la suppression de son compte, mais il est le dernier administrateur actif et l'espace compte encore d'autres membres : la suppression est donc en attente. Un espace de travail doit toujours avoir un administrateur.\n\n"
    + "Pour qu'elle puisse avoir lieu, nommez un autre membre administrateur ou rétablissez un administrateur suspendu dans les paramètres des membres. Nous réessayons chaque jour.",
  es: () =>
    'Un administrador de este espacio de trabajo pidió eliminar su cuenta, pero es el último administrador activo y el espacio aún tiene otros miembros, así que la eliminación está en espera. Un espacio de trabajo siempre necesita un administrador.\n\n'
    + 'Para que continúe, haz administrador a otro miembro o restablece a un administrador suspendido en la configuración de miembros. Lo volvemos a intentar cada día.',
  it: () =>
    "Un amministratore di quest'area di lavoro ha chiesto di eliminare il proprio account, ma è l'ultimo amministratore attivo e l'area ha ancora altri membri, quindi l'eliminazione è in attesa. Un'area di lavoro deve sempre avere un amministratore.\n\n"
    + "Perché possa procedere, nomina amministratore un altro membro o ripristina un amministratore sospeso nelle impostazioni dei membri. Riproviamo ogni giorno.",
  nl: () =>
    'Een beheerder van deze werkruimte heeft gevraagd het account te verwijderen, maar is de laatste actieve beheerder en de werkruimte heeft nog andere leden, dus de verwijdering wacht. Een werkruimte moet altijd een beheerder hebben.\n\n'
    + 'Laat een ander lid beheerder worden of herstel een geschorste beheerder in de ledeninstellingen, dan kan het doorgaan. We proberen het elke dag opnieuw.',
  'pt-BR': () =>
    'Um administrador deste espaço de trabalho pediu a exclusão da própria conta, mas é o último administrador ativo e o espaço ainda tem outros membros, então a exclusão está em espera. Um espaço de trabalho sempre precisa de um administrador.\n\n'
    + 'Para que ela continue, torne outro membro administrador ou restabeleça um administrador suspenso nas configurações de membros. Tentamos novamente todos os dias.',
  ru: () =>
    'Администратор этого рабочего пространства попросил удалить свою учётную запись, но он последний действующий администратор, а в пространстве есть другие участники, поэтому удаление ожидает. Рабочему пространству всегда нужен администратор.\n\n'
    + 'Чтобы удаление продолжилось, назначьте администратором другого участника или восстановите приостановленного администратора в настройках участников. Мы повторяем попытку каждый день.',
  uk: () =>
    'Адміністратор цього робочого простору попросив видалити свій обліковий запис, але він останній чинний адміністратор, а в просторі є інші учасники, тому видалення очікує. Робочому простору завжди потрібен адміністратор.\n\n'
    + 'Щоб видалення продовжилося, призначте адміністратором іншого учасника або відновіть призупиненого адміністратора в налаштуваннях учасників. Ми повторюємо спробу щодня.',
  'zh-Hans': () =>
    '此工作区的一位管理员申请删除自己的账户，但他是最后一位有效的管理员，而工作区中还有其他成员，因此删除处于等待状态。工作区必须始终有一位管理员。\n\n'
    + '要让删除继续，请在成员设置中将另一位成员设为管理员，或恢复一位已停用的管理员。我们每天都会重试。',
  ko: () =>
    '이 워크스페이스의 관리자가 계정 삭제를 요청했지만, 그분이 마지막 활성 관리자이고 워크스페이스에 다른 멤버가 남아 있어 삭제가 보류되었습니다. 워크스페이스에는 항상 관리자가 있어야 합니다.\n\n'
    + '삭제를 진행하려면 멤버 설정에서 다른 멤버를 관리자로 지정하거나 정지된 관리자를 복구하세요. 매일 다시 시도합니다.',
})
export const accountDeletionBlockedSoleMemberBody = byLang<[]>({
  en: () =>
    'Your account was due to be deleted, but you are now the only member of this workspace. Your account can only be deleted together with the workspace.\n\n'
    + 'Sign in and remove the workspace from its settings, or invite someone to take it over. To keep your account instead, sign in and choose "Keep my account". We try again every day.',
  ja: () =>
    'アカウントの削除予定日になりましたが、いまこのワークスペースのメンバーはご自身だけです。この場合、アカウントはワークスペースと一緒にしか削除できません。\n\n'
    + 'サインインしてワークスペースの設定からワークスペースを削除するか、引き継ぐ人を招待してください。アカウントを残す場合は、サインインして「アカウントを残す」を選んでください。削除は毎日再試行します。',
  de: () =>
    'Ihr Konto sollte gelöscht werden, aber Sie sind inzwischen das einzige Mitglied dieses Arbeitsbereichs. Ihr Konto kann nur zusammen mit dem Arbeitsbereich gelöscht werden.\n\n'
    + 'Melden Sie sich an und entfernen Sie den Arbeitsbereich in seinen Einstellungen, oder laden Sie jemanden ein, der ihn übernimmt. Um Ihr Konto zu behalten, melden Sie sich an und wählen Sie „Konto behalten“. Wir versuchen es täglich erneut.',
  fr: () =>
    "Votre compte devait être supprimé, mais vous êtes désormais le seul membre de cet espace de travail. Votre compte ne peut être supprimé qu'avec l'espace de travail.\n\n"
    + "Connectez-vous et supprimez l'espace de travail depuis ses paramètres, ou invitez quelqu'un à le reprendre. Pour conserver votre compte, connectez-vous et choisissez « Conserver mon compte ». Nous réessayons chaque jour.",
  es: () =>
    'Tu cuenta debía eliminarse, pero ahora eres el único miembro de este espacio de trabajo. Tu cuenta solo puede eliminarse junto con el espacio de trabajo.\n\n'
    + 'Inicia sesión y elimina el espacio de trabajo desde su configuración, o invita a alguien para que se haga cargo. Para conservar tu cuenta, inicia sesión y elige «Conservar mi cuenta». Lo volvemos a intentar cada día.',
  it: () =>
    "Il tuo account doveva essere eliminato, ma ora sei l'unico membro di quest'area di lavoro. Il tuo account può essere eliminato solo insieme all'area di lavoro.\n\n"
    + "Accedi ed elimina l'area di lavoro dalle sue impostazioni, oppure invita qualcuno a prenderla in carico. Per mantenere il tuo account, accedi e scegli «Mantieni il mio account». Riproviamo ogni giorno.",
  nl: () =>
    'Je account zou worden verwijderd, maar je bent nu het enige lid van deze werkruimte. Je account kan alleen samen met de werkruimte worden verwijderd.\n\n'
    + 'Log in en verwijder de werkruimte via de instellingen, of nodig iemand uit om haar over te nemen. Wil je je account houden, log dan in en kies „Mijn account behouden”. We proberen het elke dag opnieuw.',
  'pt-BR': () =>
    'Sua conta seria excluída, mas agora você é o único membro deste espaço de trabalho. Sua conta só pode ser excluída junto com o espaço de trabalho.\n\n'
    + 'Entre e exclua o espaço de trabalho nas configurações dele, ou convide alguém para assumi-lo. Para manter sua conta, entre e escolha “Manter minha conta”. Tentamos novamente todos os dias.',
  ru: () =>
    'Вашу учётную запись должны были удалить, но теперь вы единственный участник этого рабочего пространства. Вашу учётную запись можно удалить только вместе с рабочим пространством.\n\n'
    + 'Войдите и удалите рабочее пространство в его настройках или пригласите того, кто возьмёт его на себя. Чтобы сохранить учётную запись, войдите и выберите «Сохранить учётную запись». Мы пробуем снова каждый день.',
  uk: () =>
    'Ваш обліковий запис мали видалити, але тепер ви єдиний учасник цього робочого простору. Ваш обліковий запис можна видалити лише разом із робочим простором.\n\n'
    + 'Увійдіть і видаліть робочий простір у його налаштуваннях або запросіть того, хто його перебере. Щоб зберегти обліковий запис, увійдіть і виберіть «Зберегти обліковий запис». Ми пробуємо знову щодня.',
  'zh-Hans': () =>
    '你的账户已到删除日期，但你现在是此工作区唯一的成员。你的账户只能与工作区一起删除。\n\n'
    + '请登录并在工作区设置中删除工作区，或邀请他人接管。如果想保留账户，请登录并选择“保留我的账户”。我们每天都会重试。',
  ko: () =>
    '계정 삭제 예정일이 되었지만, 현재 회원님이 이 워크스페이스의 유일한 멤버입니다. 이 경우 계정은 워크스페이스와 함께만 삭제할 수 있습니다.\n\n'
    + '로그인하여 워크스페이스 설정에서 워크스페이스를 삭제하거나, 이어받을 사람을 초대하세요. 계정을 유지하려면 로그인하여 "계정 유지"를 선택하세요. 매일 다시 시도합니다.',
})

// Personal data export is ready. The date is when the file is deleted (seven days after build).
// The link opens Settings. The file is only served to a signed-in browser.
export const dataExportReadySubject = byLang<[]>({
  en: () => 'Your data export is ready',
  ja: () => 'データのエクスポートができあがりました',
  de: () => 'Ihr Datenexport ist fertig',
  fr: () => "L'export de vos données est prêt",
  es: () => 'La exportación de tus datos está lista',
  it: () => "L'esportazione dei tuoi dati è pronta",
  nl: () => 'Je gegevensexport is klaar',
  'pt-BR': () => 'A exportação dos seus dados está pronta',
  ru: () => 'Экспорт ваших данных готов',
  uk: () => 'Експорт ваших даних готовий',
  'zh-Hans': () => '你的数据导出已准备好',
  ko: () => '데이터 내보내기가 준비되었습니다',
})
export const dataExportReadyBody = byLang<[string]>({
  en: (date) =>
    `The export of your data from this workspace is ready. Sign in and download it from Settings, under Account and Data. The file is deleted on ${date}.\n\n`
    + 'It holds your profile and settings, the pages you created as Markdown, and the comments you wrote. Passwords, codes and keys are never included.',
  ja: (date) =>
    `このワークスペースにあるご自身のデータのエクスポートができあがりました。サインインして、設定の「アカウント」にある「データ」からダウンロードしてください。ファイルは ${date} に削除されます。\n\n`
    + 'プロフィールと設定、作成したページ（Markdown）、書いたコメントが入っています。パスワードや認証コード、キーは含まれません。',
  de: (date) =>
    `Der Export Ihrer Daten aus diesem Arbeitsbereich ist fertig. Melden Sie sich an und laden Sie ihn unter Einstellungen, Konto und Daten herunter. Die Datei wird am ${date} gelöscht.\n\n`
    + 'Sie enthält Ihr Profil und Ihre Einstellungen, die von Ihnen erstellten Seiten als Markdown und Ihre Kommentare. Passwörter, Codes und Schlüssel sind nie enthalten.',
  fr: (date) =>
    `L'export de vos données de cet espace de travail est prêt. Connectez-vous et téléchargez-le dans Paramètres, sous Compte et Données. Le fichier sera supprimé le ${date}.\n\n`
    + "Il contient votre profil et vos paramètres, les pages que vous avez créées au format Markdown et vos commentaires. Les mots de passe, codes et clés n'y figurent jamais.",
  es: (date) =>
    `La exportación de tus datos de este espacio de trabajo está lista. Inicia sesión y descárgala en Ajustes, en Cuenta y Datos. El archivo se eliminará el ${date}.\n\n`
    + 'Contiene tu perfil y tus ajustes, las páginas que creaste en Markdown y tus comentarios. Nunca incluye contraseñas, códigos ni claves.',
  it: (date) =>
    `L'esportazione dei tuoi dati di quest'area di lavoro è pronta. Accedi e scaricala da Impostazioni, in Account e Dati. Il file verrà eliminato il ${date}.\n\n`
    + 'Contiene il tuo profilo e le tue impostazioni, le pagine che hai creato in Markdown e i tuoi commenti. Password, codici e chiavi non sono mai inclusi.',
  nl: (date) =>
    `De export van je gegevens uit deze werkruimte is klaar. Log in en download hem via Instellingen, onder Account en Gegevens. Het bestand wordt op ${date} verwijderd.\n\n`
    + "Hij bevat je profiel en instellingen, de pagina's die je hebt gemaakt als Markdown en je reacties. Wachtwoorden, codes en sleutels zitten er nooit in.",
  'pt-BR': (date) =>
    `A exportação dos seus dados deste espaço de trabalho está pronta. Entre e baixe em Configurações, em Conta e Dados. O arquivo será excluído em ${date}.\n\n`
    + 'Ela contém seu perfil e suas configurações, as páginas que você criou em Markdown e seus comentários. Senhas, códigos e chaves nunca são incluídos.',
  ru: (date) =>
    `Экспорт ваших данных из этого рабочего пространства готов. Войдите и скачайте его в разделе «Настройки», «Учётная запись» и «Данные». Файл будет удалён ${date}.\n\n`
    + 'В нём ваш профиль и настройки, созданные вами страницы в формате Markdown и ваши комментарии. Пароли, коды и ключи в него никогда не попадают.',
  uk: (date) =>
    `Експорт ваших даних із цього робочого простору готовий. Увійдіть і завантажте його в розділі «Налаштування», «Обліковий запис» і «Дані». Файл буде видалено ${date}.\n\n`
    + 'У ньому ваш профіль і налаштування, створені вами сторінки у форматі Markdown та ваші коментарі. Паролі, коди й ключі в нього ніколи не потрапляють.',
  'zh-Hans': (date) =>
    `你在此工作区的数据导出已准备好。请登录后在“设置”的“账户”和“数据”中下载。文件将于 ${date} 删除。\n\n`
    + '其中包含你的个人资料和设置、你创建的页面（Markdown 格式）以及你发表的评论。密码、验证码和密钥不会被包含在内。',
  ko: (date) =>
    `이 워크스페이스에서 내 데이터를 내보낸 파일이 준비되었습니다. 로그인한 뒤 설정의 계정, 데이터에서 내려받으세요. 파일은 ${date}에 삭제됩니다.\n\n`
    + '프로필과 설정, 내가 만든 페이지(Markdown), 내가 쓴 댓글이 들어 있습니다. 비밀번호, 코드, 키는 포함되지 않습니다.',
})
export const dataExportOpenLabel = byLang<[]>({
  en: () => 'Open Settings',
  ja: () => '設定を開く',
  de: () => 'Einstellungen öffnen',
  fr: () => 'Ouvrir les paramètres',
  es: () => 'Abrir ajustes',
  it: () => 'Apri le impostazioni',
  nl: () => 'Instellingen openen',
  'pt-BR': () => 'Abrir configurações',
  ru: () => 'Открыть настройки',
  uk: () => 'Відкрити налаштування',
  'zh-Hans': () => '打开设置',
  ko: () => '설정 열기',
})

// A webhook was disabled after about a day of failed deliveries. Sent to every admin once.
// `last` is an HTTP status or error class, never a response body. Values are not translated.
export const webhookDisabledAdminSubject = byLang<[]>({
  en: () => 'A webhook was turned off because it kept failing',
  ja: () => 'Webhook を停止しました（約 1 日、配信に失敗し続けたため）',
  de: () => 'Ein Webhook wurde abgeschaltet, weil er dauerhaft fehlgeschlagen ist',
  fr: () => "Un webhook a été désactivé parce qu'il échouait en continu",
  es: () => 'Se desactivó un webhook porque no dejaba de fallar',
  it: () => 'Un webhook è stato disattivato perché continuava a fallire',
  nl: () => 'Een webhook is uitgezet omdat hij steeds bleef falen',
  'pt-BR': () => 'Um webhook foi desativado porque continuou falhando',
  ru: () => 'Вебхук отключён, потому что доставка постоянно не удавалась',
  uk: () => 'Вебхук вимкнено, бо доставка постійно не вдавалася',
  'zh-Hans': () => '一个 Webhook 因持续失败已被停用',
  ko: () => '계속 실패하여 웹훅이 중지되었습니다',
})
export const webhookDisabledAdminBody = byLang<[string, string, string]>({
  en: (url, since, last) =>
    `Deliveries to ${url} have failed for about a day, since ${since}, so this webhook was turned off. The last error was: ${last}.\n\n`
    + 'Nothing is sent to it until you turn it on again, and events that happened while it was off are not sent later. '
    + 'Fix the receiving end, then turn the webhook back on in the admin settings.',
  ja: (url, since, last) =>
    `${url} への配信が ${since} から約 1 日続けて失敗したため、この Webhook を停止しました。直近のエラー: ${last}\n\n`
    + '再び有効にするまで何も送信されず、停止中に起きたイベントはあとから送られません。'
    + '受信側を直してから、管理設定で Webhook を有効に戻してください。',
  de: (url, since, last) =>
    `Zustellungen an ${url} sind seit ${since}, also etwa einen Tag lang, fehlgeschlagen, deshalb wurde dieser Webhook abgeschaltet. Der letzte Fehler war: ${last}.\n\n`
    + 'Bis Sie ihn wieder einschalten, wird nichts an ihn gesendet, und Ereignisse aus der Zeit der Abschaltung werden nicht nachgeliefert. '
    + 'Beheben Sie das Problem auf der Empfängerseite und schalten Sie den Webhook dann in den Admin-Einstellungen wieder ein.',
  fr: (url, since, last) =>
    `Les envois vers ${url} échouent depuis ${since}, soit environ un jour, donc ce webhook a été désactivé. La dernière erreur était : ${last}.\n\n`
    + "Rien ne lui est envoyé tant que vous ne le réactivez pas, et les événements survenus pendant la désactivation ne sont pas renvoyés ensuite. "
    + "Corrigez le côté récepteur, puis réactivez le webhook dans les paramètres d'administration.",
  es: (url, since, last) =>
    `Los envíos a ${url} llevan fallando desde ${since}, casi un día, así que este webhook se desactivó. El último error fue: ${last}.\n\n`
    + 'No se le enviará nada hasta que lo vuelvas a activar, y los eventos ocurridos mientras estaba desactivado no se envían después. '
    + 'Arregla el extremo receptor y vuelve a activar el webhook en los ajustes de administración.',
  it: (url, since, last) =>
    `Le consegne a ${url} falliscono da ${since}, cioè da circa un giorno, quindi questo webhook è stato disattivato. L'ultimo errore era: ${last}.\n\n`
    + "Non gli viene inviato nulla finché non lo riattivi, e gli eventi avvenuti mentre era disattivato non vengono inviati in seguito. "
    + "Correggi il lato ricevente, poi riattiva il webhook nelle impostazioni di amministrazione.",
  nl: (url, since, last) =>
    `Leveringen aan ${url} mislukken al sinds ${since}, ongeveer een dag, dus deze webhook is uitgezet. De laatste fout was: ${last}.\n\n`
    + 'Er wordt niets naartoe gestuurd totdat je hem weer aanzet, en gebeurtenissen uit de tijd dat hij uit stond worden later niet nagestuurd. '
    + 'Herstel de ontvangende kant en zet de webhook daarna weer aan in de beheerinstellingen.',
  'pt-BR': (url, since, last) =>
    `As entregas para ${url} falham desde ${since}, cerca de um dia, então este webhook foi desativado. O último erro foi: ${last}.\n\n`
    + 'Nada será enviado a ele até que você o ative de novo, e os eventos ocorridos enquanto ele estava desativado não são enviados depois. '
    + 'Corrija o lado receptor e depois ative o webhook novamente nas configurações de administração.',
  ru: (url, since, last) =>
    `Доставка на ${url} не удаётся с ${since}, то есть около суток, поэтому этот вебхук отключён. Последняя ошибка: ${last}.\n\n`
    + 'Пока вы не включите его снова, ему ничего не отправляется, а события, произошедшие во время отключения, потом не досылаются. '
    + 'Исправьте принимающую сторону и снова включите вебхук в настройках администратора.',
  uk: (url, since, last) =>
    `Доставка на ${url} не вдається з ${since}, тобто приблизно добу, тому цей вебхук вимкнено. Остання помилка: ${last}.\n\n`
    + 'Доки ви не ввімкнете його знову, йому нічого не надсилається, а події, що сталися під час вимкнення, потім не досилаються. '
    + 'Виправте приймальну сторону й знову ввімкніть вебхук у налаштуваннях адміністратора.',
  'zh-Hans': (url, since, last) =>
    `发送到 ${url} 的请求自 ${since} 起持续失败约一天，因此该 Webhook 已被停用。最后一次错误：${last}\n\n`
    + '在你重新启用之前不会向它发送任何内容，停用期间发生的事件之后也不会补发。'
    + '请先修复接收端，再在管理设置中重新启用该 Webhook。',
  ko: (url, since, last) =>
    `${url} 로의 전송이 ${since} 부터 약 하루 동안 계속 실패하여 이 웹훅을 중지했습니다. 마지막 오류: ${last}\n\n`
    + '다시 켜기 전까지는 아무것도 전송되지 않으며, 중지된 동안 발생한 이벤트는 나중에 전송되지 않습니다. '
    + '수신 쪽을 고친 뒤 관리 설정에서 웹훅을 다시 켜 주세요.',
})
export const webhookDisabledAdminOpenLabel = byLang<[]>({
  en: () => 'Open the webhook settings',
  ja: () => 'Webhook の設定を開く',
  de: () => 'Webhook-Einstellungen öffnen',
  fr: () => 'Ouvrir les paramètres des webhooks',
  es: () => 'Abrir los ajustes de webhooks',
  it: () => 'Apri le impostazioni dei webhook',
  nl: () => 'Open de webhookinstellingen',
  'pt-BR': () => 'Abrir as configurações de webhooks',
  ru: () => 'Открыть настройки вебхуков',
  uk: () => 'Відкрити налаштування вебхуків',
  'zh-Hans': () => '打开 Webhook 设置',
  ko: () => '웹훅 설정 열기',
})

// Workspace removal notices to every admin: requested, a reminder a week before the purge, restored.
// `date` is preformatted. 30 and 14 are WORKSPACE_REMOVAL_GRACE_DAYS and BACKUP_RETENTION_DAYS,
// written into the prose to match the terms and privacy policy.
export const workspaceRemovalRequestedSubject = byLang<[]>({
  en: () => 'This workspace is scheduled for removal',
  ja: () => 'このワークスペースの削除が予約されました',
  de: () => 'Dieser Arbeitsbereich wird zur Entfernung vorgemerkt',
  fr: () => 'La suppression de cet espace de travail est programmée',
  es: () => 'Se ha programado la eliminación de este espacio de trabajo',
  it: () => "L'eliminazione di questo spazio di lavoro è stata programmata",
  nl: () => 'Deze werkruimte staat gepland voor verwijdering',
  'pt-BR': () => 'A remoção deste espaço de trabalho foi agendada',
  ru: () => 'Удаление этого рабочего пространства запланировано',
  uk: () => 'Видалення цього робочого простору заплановано',
  'zh-Hans': () => '此工作区已被安排删除',
  ko: () => '이 워크스페이스의 삭제가 예약되었습니다',
})
export const workspaceRemovalRequestedBody = byLang<[string]>({
  en: (date) =>
    `An administrator asked for this workspace to be removed. It will be deleted for good on ${date}.\n\n`
    + 'Until then the workspace is read-only: everyone can still read and export their pages, but nothing can be changed. Billing has stopped.\n\n'
    + 'To keep the workspace, an administrator can restore it from Admin > Workspace before that date. After the deletion, copies in backups are gone 14 days later.',
  ja: (date) =>
    `管理者がこのワークスペースの削除を申し込みました。${date} に完全に削除されます。\n\n`
    + 'それまでは閲覧専用になり、ページの閲覧とエクスポートはできますが、変更はできません。請求も止めています。\n\n'
    + '削除を取りやめる場合は、その日までに管理者が「管理 > ワークスペース」から元に戻してください。削除後も、バックアップに残る複製は 14 日後に消去されます。',
  de: (date) =>
    `Ein Administrator hat die Entfernung dieses Arbeitsbereichs beantragt. Er wird am ${date} endgültig gelöscht.\n\n`
    + 'Bis dahin ist der Arbeitsbereich schreibgeschützt: Alle können ihre Seiten weiterhin lesen und exportieren, aber nichts lässt sich ändern. Die Abrechnung ist beendet.\n\n'
    + 'Um den Arbeitsbereich zu behalten, kann ein Administrator ihn vor diesem Datum unter Admin > Arbeitsbereich wiederherstellen. Nach der Löschung sind Kopien in Sicherungen 14 Tage später verschwunden.',
  fr: (date) =>
    `Un administrateur a demandé la suppression de cet espace de travail. Il sera supprimé définitivement le ${date}.\n\n`
    + "D'ici là, l'espace de travail est en lecture seule : chacun peut encore lire et exporter ses pages, mais rien ne peut être modifié. La facturation est arrêtée.\n\n"
    + 'Pour le conserver, un administrateur peut le restaurer depuis Admin > Espace de travail avant cette date. Après la suppression, les copies dans les sauvegardes disparaissent 14 jours plus tard.',
  es: (date) =>
    `Un administrador ha pedido eliminar este espacio de trabajo. Se borrará definitivamente el ${date}.\n\n`
    + 'Hasta entonces el espacio es de solo lectura: todos pueden seguir leyendo y exportando sus páginas, pero no se puede cambiar nada. La facturación se ha detenido.\n\n'
    + 'Para conservarlo, un administrador puede restaurarlo desde Administración > Espacio de trabajo antes de esa fecha. Tras la eliminación, las copias en las copias de seguridad desaparecen 14 días después.',
  it: (date) =>
    `Un amministratore ha chiesto di rimuovere questo spazio di lavoro. Verrà eliminato definitivamente il ${date}.\n\n`
    + 'Fino ad allora lo spazio è di sola lettura: tutti possono ancora leggere ed esportare le proprie pagine, ma non si può modificare nulla. La fatturazione è stata interrotta.\n\n'
    + "Per mantenerlo, un amministratore può ripristinarlo da Amministrazione > Spazio di lavoro prima di quella data. Dopo l'eliminazione, le copie nei backup scompaiono 14 giorni più tardi.",
  nl: (date) =>
    `Een beheerder heeft gevraagd deze werkruimte te verwijderen. Op ${date} wordt ze definitief verwijderd.\n\n`
    + "Tot die tijd is de werkruimte alleen-lezen: iedereen kan pagina's nog lezen en exporteren, maar er kan niets worden gewijzigd. De facturering is gestopt.\n\n"
    + 'Om de werkruimte te behouden kan een beheerder haar vóór die datum herstellen via Beheer > Werkruimte. Na de verwijdering zijn kopieën in back-ups 14 dagen later verdwenen.',
  'pt-BR': (date) =>
    `Um administrador pediu a remoção deste espaço de trabalho. Ele será excluído definitivamente em ${date}.\n\n`
    + 'Até lá, o espaço fica somente para leitura: todos ainda podem ler e exportar suas páginas, mas nada pode ser alterado. A cobrança foi interrompida.\n\n'
    + 'Para mantê-lo, um administrador pode restaurá-lo em Administração > Espaço de trabalho antes dessa data. Após a exclusão, as cópias nos backups desaparecem 14 dias depois.',
  ru: (date) =>
    `Администратор запросил удаление этого рабочего пространства. Оно будет удалено безвозвратно ${date}.\n\n`
    + 'До этого пространство доступно только для чтения: все могут читать и экспортировать свои страницы, но менять ничего нельзя. Оплата приостановлена.\n\n'
    + 'Чтобы сохранить пространство, администратор может восстановить его в разделе «Администрирование > Рабочее пространство» до этой даты. После удаления копии в резервных копиях исчезают через 14 дней.',
  uk: (date) =>
    `Адміністратор запросив видалення цього робочого простору. Його буде остаточно видалено ${date}.\n\n`
    + 'До того часу простір доступний лише для читання: усі можуть читати й експортувати свої сторінки, але змінювати нічого не можна. Оплату призупинено.\n\n'
    + 'Щоб зберегти простір, адміністратор може відновити його в розділі «Адміністрування > Робочий простір» до цієї дати. Після видалення копії в резервних копіях зникають через 14 днів.',
  'zh-Hans': (date) =>
    `管理员申请删除此工作区，它将于 ${date} 被永久删除。\n\n`
    + '在此之前工作区为只读：所有人仍可阅读和导出自己的页面，但无法做任何修改。计费已停止。\n\n'
    + '如需保留，管理员可在该日期之前于“管理 > 工作区”中恢复。删除后，备份中的副本会在 14 天后清除。',
  ko: (date) =>
    `관리자가 이 워크스페이스의 삭제를 요청했습니다. ${date}에 완전히 삭제됩니다.\n\n`
    + '그때까지는 읽기 전용이어서 페이지를 읽고 내보낼 수는 있지만 아무것도 변경할 수 없습니다. 결제는 중단되었습니다.\n\n'
    + "삭제를 취소하려면 그 날짜 전에 관리자가 '관리 > 워크스페이스'에서 복원하세요. 삭제 후 백업에 남은 사본은 14일 뒤에 지워집니다.",
})
export const workspaceRemovalReminderSubject = byLang<[]>({
  en: () => 'Reminder: this workspace will be deleted soon',
  ja: () => 'まもなくこのワークスペースが削除されます',
  de: () => 'Erinnerung: Dieser Arbeitsbereich wird bald gelöscht',
  fr: () => 'Rappel : cet espace de travail sera bientôt supprimé',
  es: () => 'Recordatorio: este espacio de trabajo se eliminará pronto',
  it: () => 'Promemoria: questo spazio di lavoro sarà presto eliminato',
  nl: () => 'Herinnering: deze werkruimte wordt binnenkort verwijderd',
  'pt-BR': () => 'Lembrete: este espaço de trabalho será excluído em breve',
  ru: () => 'Напоминание: это рабочее пространство скоро будет удалено',
  uk: () => 'Нагадування: цей робочий простір скоро буде видалено',
  'zh-Hans': () => '提醒：此工作区即将被删除',
  ko: () => '알림: 이 워크스페이스가 곧 삭제됩니다',
})
export const workspaceRemovalReminderBody = byLang<[string]>({
  en: (date) =>
    `This workspace will be deleted for good on ${date}, in about a week. Every page, file and member record in it will be removed.\n\n`
    + 'If you need a copy, export it now. To keep the workspace, an administrator can restore it from Admin > Workspace before that date.',
  ja: (date) =>
    `このワークスペースは ${date}（約 1 週間後）に完全に削除されます。ページ、ファイル、メンバーの情報もすべて削除されます。\n\n`
    + 'コピーが必要な場合は、今のうちにエクスポートしてください。削除を取りやめる場合は、その日までに管理者が「管理 > ワークスペース」から元に戻してください。',
  de: (date) =>
    `Dieser Arbeitsbereich wird am ${date}, also in etwa einer Woche, endgültig gelöscht. Alle Seiten, Dateien und Mitgliedsdaten werden entfernt.\n\n`
    + 'Wenn Sie eine Kopie brauchen, exportieren Sie sie jetzt. Um den Arbeitsbereich zu behalten, kann ein Administrator ihn vor diesem Datum unter Admin > Arbeitsbereich wiederherstellen.',
  fr: (date) =>
    `Cet espace de travail sera supprimé définitivement le ${date}, dans environ une semaine. Toutes les pages, tous les fichiers et toutes les fiches de membres seront supprimés.\n\n`
    + "Si vous avez besoin d'une copie, exportez-la maintenant. Pour conserver l'espace, un administrateur peut le restaurer depuis Admin > Espace de travail avant cette date.",
  es: (date) =>
    `Este espacio de trabajo se eliminará definitivamente el ${date}, dentro de una semana aproximadamente. Se borrarán todas las páginas, archivos y datos de miembros.\n\n`
    + 'Si necesitas una copia, expórtala ahora. Para conservarlo, un administrador puede restaurarlo desde Administración > Espacio de trabajo antes de esa fecha.',
  it: (date) =>
    `Questo spazio di lavoro sarà eliminato definitivamente il ${date}, tra circa una settimana. Verranno rimosse tutte le pagine, i file e i dati dei membri.\n\n`
    + 'Se ti serve una copia, esportala adesso. Per mantenerlo, un amministratore può ripristinarlo da Amministrazione > Spazio di lavoro prima di quella data.',
  nl: (date) =>
    `Deze werkruimte wordt op ${date}, over ongeveer een week, definitief verwijderd. Alle pagina's, bestanden en ledengegevens verdwijnen.\n\n`
    + 'Heb je een kopie nodig, exporteer die dan nu. Om de werkruimte te behouden kan een beheerder haar vóór die datum herstellen via Beheer > Werkruimte.',
  'pt-BR': (date) =>
    `Este espaço de trabalho será excluído definitivamente em ${date}, daqui a cerca de uma semana. Todas as páginas, arquivos e dados de membros serão removidos.\n\n`
    + 'Se precisar de uma cópia, exporte agora. Para mantê-lo, um administrador pode restaurá-lo em Administração > Espaço de trabalho antes dessa data.',
  ru: (date) =>
    `Это рабочее пространство будет удалено безвозвратно ${date}, примерно через неделю. Будут удалены все страницы, файлы и данные участников.\n\n`
    + 'Если нужна копия, экспортируйте её сейчас. Чтобы сохранить пространство, администратор может восстановить его в разделе «Администрирование > Рабочее пространство» до этой даты.',
  uk: (date) =>
    `Цей робочий простір буде остаточно видалено ${date}, приблизно за тиждень. Буде видалено всі сторінки, файли та дані учасників.\n\n`
    + 'Якщо потрібна копія, експортуйте її зараз. Щоб зберегти простір, адміністратор може відновити його в розділі «Адміністрування > Робочий простір» до цієї дати.',
  'zh-Hans': (date) =>
    `此工作区将于 ${date}（约一周后）被永久删除，其中所有页面、文件和成员信息都会被清除。\n\n`
    + '如果需要副本，请现在导出。如需保留，管理员可在该日期之前于“管理 > 工作区”中恢复。',
  ko: (date) =>
    `이 워크스페이스는 ${date}(약 일주일 뒤)에 완전히 삭제됩니다. 모든 페이지, 파일, 멤버 정보가 지워집니다.\n\n`
    + "사본이 필요하면 지금 내보내 두세요. 삭제를 취소하려면 그 날짜 전에 관리자가 '관리 > 워크스페이스'에서 복원하세요.",
})
export const workspaceRemovalRestoredSubject = byLang<[]>({
  en: () => 'This workspace was restored and will not be deleted',
  ja: () => 'このワークスペースは元に戻され、削除されません',
  de: () => 'Dieser Arbeitsbereich wurde wiederhergestellt und wird nicht gelöscht',
  fr: () => 'Cet espace de travail a été restauré et ne sera pas supprimé',
  es: () => 'Este espacio de trabajo se restauró y no se eliminará',
  it: () => 'Questo spazio di lavoro è stato ripristinato e non verrà eliminato',
  nl: () => 'Deze werkruimte is hersteld en wordt niet verwijderd',
  'pt-BR': () => 'Este espaço de trabalho foi restaurado e não será excluído',
  ru: () => 'Рабочее пространство восстановлено и не будет удалено',
  uk: () => 'Робочий простір відновлено, його не буде видалено',
  'zh-Hans': () => '此工作区已恢复，不会被删除',
  ko: () => '이 워크스페이스가 복원되어 삭제되지 않습니다',
})
export const workspaceRemovalRestoredBody = byLang<[]>({
  en: () => 'An administrator took back the removal of this workspace. It is open for editing again and nothing will be deleted.\n\nIf you did not expect this, check the workspace settings.',
  ja: () => '管理者がこのワークスペースの削除を取りやめました。再び編集できるようになり、何も削除されません。\n\n心当たりがない場合は、ワークスペースの設定を確認してください。',
  de: () => 'Ein Administrator hat die Entfernung dieses Arbeitsbereichs zurückgenommen. Er kann wieder bearbeitet werden, und nichts wird gelöscht.\n\nWenn Sie das nicht erwartet haben, prüfen Sie die Einstellungen des Arbeitsbereichs.',
  fr: () => "Un administrateur a annulé la suppression de cet espace de travail. Il est de nouveau modifiable et rien ne sera supprimé.\n\nSi vous ne vous y attendiez pas, vérifiez les paramètres de l'espace de travail.",
  es: () => 'Un administrador canceló la eliminación de este espacio de trabajo. Se puede volver a editar y no se borrará nada.\n\nSi no lo esperabas, revisa los ajustes del espacio de trabajo.',
  it: () => 'Un amministratore ha annullato la rimozione di questo spazio di lavoro. È di nuovo modificabile e non verrà eliminato nulla.\n\nSe non te lo aspettavi, controlla le impostazioni dello spazio di lavoro.',
  nl: () => 'Een beheerder heeft de verwijdering van deze werkruimte ingetrokken. Ze is weer te bewerken en er wordt niets verwijderd.\n\nVerwachtte je dit niet, controleer dan de instellingen van de werkruimte.',
  'pt-BR': () => 'Um administrador cancelou a remoção deste espaço de trabalho. Ele pode ser editado de novo e nada será excluído.\n\nSe você não esperava por isso, confira as configurações do espaço de trabalho.',
  ru: () => 'Администратор отменил удаление этого рабочего пространства. Его снова можно редактировать, ничего не будет удалено.\n\nЕсли вы этого не ожидали, проверьте настройки рабочего пространства.',
  uk: () => 'Адміністратор скасував видалення цього робочого простору. Його знову можна редагувати, нічого не буде видалено.\n\nЯкщо ви цього не очікували, перевірте налаштування робочого простору.',
  'zh-Hans': () => '管理员已取消删除此工作区。它可以再次编辑，不会删除任何内容。\n\n如果这不在你的预期之内，请检查工作区设置。',
  ko: () => '관리자가 이 워크스페이스의 삭제를 취소했습니다. 다시 편집할 수 있으며 아무것도 삭제되지 않습니다.\n\n예상하지 못한 일이라면 워크스페이스 설정을 확인하세요.',
})
export const workspaceRemovalOpenLabel = byLang<[]>({
  en: () => 'Open the workspace settings',
  ja: () => 'ワークスペースの設定を開く',
  de: () => 'Einstellungen des Arbeitsbereichs öffnen',
  fr: () => "Ouvrir les paramètres de l'espace de travail",
  es: () => 'Abrir los ajustes del espacio de trabajo',
  it: () => 'Apri le impostazioni dello spazio di lavoro',
  nl: () => 'Open de instellingen van de werkruimte',
  'pt-BR': () => 'Abrir as configurações do espaço de trabalho',
  ru: () => 'Открыть настройки рабочего пространства',
  uk: () => 'Відкрити налаштування робочого простору',
  'zh-Hans': () => '打开工作区设置',
  ko: () => '워크스페이스 설정 열기',
})

// Plan grant mails (voucher or operator grant with an end date), sent to every admin. `kept` is the
// end of the downgrade grace period.
export const planGrantEndingSubject = byLang<[string]>({
  en: (plan) => `This workspace's ${plan} plan ends soon`,
  ja: (plan) => `このワークスペースの ${plan} プランはまもなく終了します`,
  de: (plan) => `Der ${plan}-Tarif dieses Arbeitsbereichs endet bald`,
  fr: (plan) => `L'offre ${plan} de cet espace de travail se termine bientôt`,
  es: (plan) => `El plan ${plan} de este espacio de trabajo termina pronto`,
  it: (plan) => `Il piano ${plan} di questo spazio di lavoro termina a breve`,
  nl: (plan) => `Het ${plan}-abonnement van deze werkruimte eindigt binnenkort`,
  'pt-BR': (plan) => `O plano ${plan} deste espaço de trabalho termina em breve`,
  ru: (plan) => `Тариф ${plan} этого рабочего пространства скоро закончится`,
  uk: (plan) => `Тариф ${plan} цього робочого простору скоро завершиться`,
  'zh-Hans': (plan) => `此工作区的 ${plan} 套餐即将结束`,
  ko: (plan) => `이 워크스페이스의 ${plan} 요금제가 곧 종료됩니다`,
})
export const planGrantEndingBody = byLang<[string, string, string]>({
  en: (plan, end, kept) =>
    `The ${plan} plan given to this workspace ends on ${end}. Its features stay until ${kept}; after that the workspace moves to the plan it pays for.\n\n`
    + `To keep ${plan}, subscribe from the billing page in the admin settings. Nothing is charged before ${end}.`,
  ja: (plan, end, kept) =>
    `このワークスペースに付与された ${plan} プランは ${end} に終了します。機能は ${kept} まで使えます。その後は、支払っているプランに戻ります。\n\n`
    + `${plan} を続けるには、管理設定の請求ページから購読してください。${end} までは請求されません。`,
  de: (plan, end, kept) =>
    `Der diesem Arbeitsbereich gewährte ${plan}-Tarif endet am ${end}. Die Funktionen bleiben bis ${kept}; danach gilt der bezahlte Tarif.\n\n`
    + `Um ${plan} zu behalten, abonnieren Sie auf der Abrechnungsseite in den Admin-Einstellungen. Vor dem ${end} wird nichts berechnet.`,
  fr: (plan, end, kept) =>
    `L'offre ${plan} accordée à cet espace de travail se termine le ${end}. Ses fonctionnalités restent disponibles jusqu'au ${kept} ; ensuite l'espace passe à l'offre qu'il paie.\n\n`
    + `Pour garder ${plan}, abonnez-vous depuis la page de facturation des paramètres d'administration. Rien n'est facturé avant le ${end}.`,
  es: (plan, end, kept) =>
    `El plan ${plan} otorgado a este espacio de trabajo termina el ${end}. Sus funciones siguen hasta el ${kept}; después, el espacio pasa al plan que paga.\n\n`
    + `Para mantener ${plan}, suscríbete desde la página de facturación de los ajustes de administración. No se cobra nada antes del ${end}.`,
  it: (plan, end, kept) =>
    `Il piano ${plan} concesso a questo spazio di lavoro termina il ${end}. Le funzioni restano fino al ${kept}; poi lo spazio passa al piano che paga.\n\n`
    + `Per mantenere ${plan}, abbonati dalla pagina di fatturazione nelle impostazioni di amministrazione. Nulla viene addebitato prima del ${end}.`,
  nl: (plan, end, kept) =>
    `Het aan deze werkruimte gegeven ${plan}-abonnement eindigt op ${end}. De functies blijven tot ${kept}; daarna geldt het abonnement waarvoor betaald wordt.\n\n`
    + `Om ${plan} te houden, abonneer je via de factuurpagina in de beheerinstellingen. Vóór ${end} wordt niets in rekening gebracht.`,
  'pt-BR': (plan, end, kept) =>
    `O plano ${plan} concedido a este espaço de trabalho termina em ${end}. Os recursos continuam até ${kept}; depois, o espaço passa ao plano que paga.\n\n`
    + `Para manter o ${plan}, assine pela página de cobrança nas configurações de administração. Nada é cobrado antes de ${end}.`,
  ru: (plan, end, kept) =>
    `Тариф ${plan}, предоставленный этому рабочему пространству, заканчивается ${end}. Возможности сохранятся до ${kept}; затем будет действовать оплачиваемый тариф.\n\n`
    + `Чтобы сохранить ${plan}, оформите подписку на странице оплаты в настройках администратора. До ${end} ничего не списывается.`,
  uk: (plan, end, kept) =>
    `Тариф ${plan}, наданий цьому робочому простору, завершується ${end}. Можливості залишаться до ${kept}; потім діятиме оплачуваний тариф.\n\n`
    + `Щоб зберегти ${plan}, оформіть підписку на сторінці оплати в налаштуваннях адміністратора. До ${end} нічого не списується.`,
  'zh-Hans': (plan, end, kept) =>
    `授予此工作区的 ${plan} 套餐将于 ${end} 结束。功能保留至 ${kept}，之后工作区将使用其付费的套餐。\n\n`
    + `如需继续使用 ${plan}，请在管理设置的账单页面订阅。${end} 之前不会收费。`,
  ko: (plan, end, kept) =>
    `이 워크스페이스에 부여된 ${plan} 요금제는 ${end}에 종료됩니다. 기능은 ${kept}까지 유지되며, 그 후에는 결제 중인 요금제로 바뀝니다.\n\n`
    + `${plan}를 계속 사용하려면 관리 설정의 결제 페이지에서 구독하세요. ${end} 전에는 요금이 청구되지 않습니다.`,
})
export const planGrantEndedSubject = byLang<[string]>({
  en: (plan) => `This workspace's ${plan} plan has ended`,
  ja: (plan) => `このワークスペースの ${plan} プランが終了しました`,
  de: (plan) => `Der ${plan}-Tarif dieses Arbeitsbereichs ist beendet`,
  fr: (plan) => `L'offre ${plan} de cet espace de travail est terminée`,
  es: (plan) => `El plan ${plan} de este espacio de trabajo ha terminado`,
  it: (plan) => `Il piano ${plan} di questo spazio di lavoro è terminato`,
  nl: (plan) => `Het ${plan}-abonnement van deze werkruimte is beëindigd`,
  'pt-BR': (plan) => `O plano ${plan} deste espaço de trabalho terminou`,
  ru: (plan) => `Тариф ${plan} этого рабочего пространства закончился`,
  uk: (plan) => `Тариф ${plan} цього робочого простору завершився`,
  'zh-Hans': (plan) => `此工作区的 ${plan} 套餐已结束`,
  ko: (plan) => `이 워크스페이스의 ${plan} 요금제가 종료되었습니다`,
})
export const planGrantEndedBody = byLang<[string, string, string]>({
  en: (plan, end, kept) =>
    `The ${plan} plan given to this workspace ended on ${end}. Its features stay until ${kept}; after that the workspace moves to the plan it pays for, `
    + 'and members beyond that plan\'s seats are suspended (their content is kept).\n\n'
    + `To keep ${plan}, subscribe from the billing page in the admin settings before ${kept}.`,
  ja: (plan, end, kept) =>
    `このワークスペースに付与された ${plan} プランは ${end} に終了しました。機能は ${kept} まで使えます。その後は支払っているプランに戻り、`
    + 'そのプランの席数を超えたメンバーは停止されます（内容は残ります）。\n\n'
    + `${plan} を続けるには、${kept} までに管理設定の請求ページから購読してください。`,
  de: (plan, end, kept) =>
    `Der diesem Arbeitsbereich gewährte ${plan}-Tarif endete am ${end}. Die Funktionen bleiben bis ${kept}; danach gilt der bezahlte Tarif, `
    + 'und Mitglieder über dessen Platzanzahl hinaus werden gesperrt (ihre Inhalte bleiben erhalten).\n\n'
    + `Um ${plan} zu behalten, abonnieren Sie vor ${kept} auf der Abrechnungsseite in den Admin-Einstellungen.`,
  fr: (plan, end, kept) =>
    `L'offre ${plan} accordée à cet espace de travail s'est terminée le ${end}. Ses fonctionnalités restent disponibles jusqu'au ${kept} ; ensuite l'espace passe à l'offre qu'il paie, `
    + 'et les membres au-delà de ses places sont suspendus (leur contenu est conservé).\n\n'
    + `Pour garder ${plan}, abonnez-vous avant le ${kept} depuis la page de facturation des paramètres d'administration.`,
  es: (plan, end, kept) =>
    `El plan ${plan} otorgado a este espacio de trabajo terminó el ${end}. Sus funciones siguen hasta el ${kept}; después, el espacio pasa al plan que paga `
    + 'y los miembros que excedan sus plazas quedan suspendidos (su contenido se conserva).\n\n'
    + `Para mantener ${plan}, suscríbete antes del ${kept} desde la página de facturación de los ajustes de administración.`,
  it: (plan, end, kept) =>
    `Il piano ${plan} concesso a questo spazio di lavoro è terminato il ${end}. Le funzioni restano fino al ${kept}; poi lo spazio passa al piano che paga `
    + 'e i membri oltre i suoi posti vengono sospesi (i loro contenuti restano).\n\n'
    + `Per mantenere ${plan}, abbonati prima del ${kept} dalla pagina di fatturazione nelle impostazioni di amministrazione.`,
  nl: (plan, end, kept) =>
    `Het aan deze werkruimte gegeven ${plan}-abonnement eindigde op ${end}. De functies blijven tot ${kept}; daarna geldt het abonnement waarvoor betaald wordt `
    + 'en leden boven het aantal plekken worden geschorst (hun inhoud blijft bewaard).\n\n'
    + `Om ${plan} te houden, abonneer je vóór ${kept} via de factuurpagina in de beheerinstellingen.`,
  'pt-BR': (plan, end, kept) =>
    `O plano ${plan} concedido a este espaço de trabalho terminou em ${end}. Os recursos continuam até ${kept}; depois, o espaço passa ao plano que paga `
    + 'e os membros além dos assentos desse plano são suspensos (o conteúdo deles é mantido).\n\n'
    + `Para manter o ${plan}, assine antes de ${kept} pela página de cobrança nas configurações de administração.`,
  ru: (plan, end, kept) =>
    `Тариф ${plan}, предоставленный этому рабочему пространству, закончился ${end}. Возможности сохранятся до ${kept}; затем будет действовать оплачиваемый тариф, `
    + 'а участники сверх его мест будут приостановлены (их материалы сохранятся).\n\n'
    + `Чтобы сохранить ${plan}, оформите подписку до ${kept} на странице оплаты в настройках администратора.`,
  uk: (plan, end, kept) =>
    `Тариф ${plan}, наданий цьому робочому простору, завершився ${end}. Можливості залишаться до ${kept}; потім діятиме оплачуваний тариф, `
    + 'а учасників понад його місця буде призупинено (їхні матеріали збережуться).\n\n'
    + `Щоб зберегти ${plan}, оформіть підписку до ${kept} на сторінці оплати в налаштуваннях адміністратора.`,
  'zh-Hans': (plan, end, kept) =>
    `授予此工作区的 ${plan} 套餐已于 ${end} 结束。功能保留至 ${kept}，之后工作区将使用其付费的套餐，`
    + '超出该套餐席位的成员将被暂停（内容会保留）。\n\n'
    + `如需继续使用 ${plan}，请在 ${kept} 之前于管理设置的账单页面订阅。`,
  ko: (plan, end, kept) =>
    `이 워크스페이스에 부여된 ${plan} 요금제는 ${end}에 종료되었습니다. 기능은 ${kept}까지 유지되며, 그 후에는 결제 중인 요금제로 바뀌고 `
    + '그 요금제의 좌석 수를 넘는 멤버는 정지됩니다(내용은 유지됩니다).\n\n'
    + `${plan}를 계속 사용하려면 ${kept} 전에 관리 설정의 결제 페이지에서 구독하세요.`,
})
export const planGrantOpenLabel = byLang<[]>({
  en: () => 'Open the billing page',
  ja: () => '請求ページを開く',
  de: () => 'Abrechnungsseite öffnen',
  fr: () => 'Ouvrir la page de facturation',
  es: () => 'Abrir la página de facturación',
  it: () => 'Apri la pagina di fatturazione',
  nl: () => 'Open de factuurpagina',
  'pt-BR': () => 'Abrir a página de cobrança',
  ru: () => 'Открыть страницу оплаты',
  uk: () => 'Відкрити сторінку оплати',
  'zh-Hans': () => '打开账单页面',
  ko: () => '결제 페이지 열기',
})
