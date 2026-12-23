// Vocabulary shared by apps/web and apps/server (the server must not depend on @wikistead/web).

// Supported locales, re-exported by both apps so the lists cannot drift.
export const LANGS = ['en', 'ja', 'de', 'fr', 'es', 'it', 'nl', 'pt-BR', 'ru', 'uk', 'zh-Hans', 'ko'] as const
export type Lang = (typeof LANGS)[number]

export function isKnownLang(v: string | null | undefined): v is Lang {
  return v != null && (LANGS as readonly string[]).includes(v)
}

// Values `fanOutFeedEvent` writes to `feed_events.event_type`. A new kind fails to compile until it
// has labels in both languages.
export type FeedEventType =
  | 'page.published'
  | 'page.restored'
  | 'page.made_public'
  | 'page.made_non_public'
  | 'comment.created'
  | 'attachment.confirmed'

// Same labels as the web app's `eventTypes.<type>`, copied verbatim so emails match the UI.
// apps/web/src/i18n/vocabulary-sync.test.ts keeps them in sync with the locale JSON.
export const EVENT_TYPE_LABELS: Record<Lang, Record<FeedEventType, string>> = {
  en: {
    'page.published': 'Page published',
    'page.restored': 'Page restored',
    'page.made_public': 'Page made public',
    'page.made_non_public': 'Page made non-public',
    'comment.created': 'New comment',
    'attachment.confirmed': 'File attached',
  },
  ja: {
    'page.published': 'ページの反映',
    'page.restored': 'ページの復元',
    'page.made_public': 'ページの Web 公開',
    'page.made_non_public': 'Web 公開の解除',
    'comment.created': '新しいコメント',
    'attachment.confirmed': 'ファイル添付',
  },
  // Verbatim copies of each locale's eventTypes.*.
  de: {
    'page.published': 'Seite veröffentlicht',
    'page.restored': 'Seite wiederhergestellt',
    'page.made_public': 'Seite öffentlich gemacht',
    'page.made_non_public': 'Seite nicht mehr öffentlich',
    'comment.created': 'Neuer Kommentar',
    'attachment.confirmed': 'Datei angehängt',
  },
  fr: {
    'page.published': 'Page publiée',
    'page.restored': 'Page restaurée',
    'page.made_public': 'Page rendue publique',
    'page.made_non_public': 'Page rendue non publique',
    'comment.created': 'Nouveau commentaire',
    'attachment.confirmed': 'Fichier joint',
  },
  es: {
    'page.published': 'Página publicada',
    'page.restored': 'Página restaurada',
    'page.made_public': 'Página hecha pública',
    'page.made_non_public': 'Página hecha no pública',
    'comment.created': 'Nuevo comentario',
    'attachment.confirmed': 'Archivo adjunto',
  },
  it: {
    'page.published': 'Pagina pubblicata',
    'page.restored': 'Pagina ripristinata',
    'page.made_public': 'Pagina resa pubblica',
    'page.made_non_public': 'Pagina resa non pubblica',
    'comment.created': 'Nuovo commento',
    'attachment.confirmed': 'Allegato',
  },
  nl: {
    'page.published': 'Pagina gepubliceerd',
    'page.restored': 'Pagina hersteld',
    'page.made_public': 'Pagina openbaar gemaakt',
    'page.made_non_public': 'Pagina niet-openbaar gemaakt',
    'comment.created': 'Nieuwe opmerking',
    'attachment.confirmed': 'Bijlage',
  },
  'pt-BR': {
    'page.published': 'Página publicada',
    'page.restored': 'Página restaurada',
    'page.made_public': 'Página tornada pública',
    'page.made_non_public': 'Página tornada não pública',
    'comment.created': 'Novo comentário',
    'attachment.confirmed': 'Anexo',
  },
  ru: {
    'page.published': 'Страница опубликована',
    'page.restored': 'Страница восстановлена',
    'page.made_public': 'Страница сделана публичной',
    'page.made_non_public': 'Страница сделана непубличной',
    'comment.created': 'Новый комментарий',
    'attachment.confirmed': 'Вложение',
  },
  uk: {
    'page.published': 'Сторінку опубліковано',
    'page.restored': 'Сторінку відновлено',
    'page.made_public': 'Сторінку зроблено публічною',
    'page.made_non_public': 'Сторінку зроблено непублічною',
    'comment.created': 'Новий коментар',
    'attachment.confirmed': 'Вкладення',
  },
  'zh-Hans': {
    'page.published': '页面已发布',
    'page.restored': '页面已恢复',
    'page.made_public': '页面已设为公开',
    'page.made_non_public': '页面已设为非公开',
    'comment.created': '新评论',
    'attachment.confirmed': '附件',
  },
  ko: {
    'page.published': '페이지가 게시됨',
    'page.restored': '페이지가 복원됨',
    'page.made_public': '페이지가 공개로 설정됨',
    'page.made_non_public': '페이지가 비공개로 설정됨',
    'comment.created': '새 댓글',
    'attachment.confirmed': '첨부 파일',
  },
}

// Built-in role names as displayed in each locale (apps/web `roleNames.*`). The server reserves
// them all, case-insensitively, as custom role names so a custom role cannot look like a built-in.
// apps/web/src/i18n/builtin-role-names-sync.test.ts keeps them in sync with the locale JSON.
export const BUILTIN_ROLE_DISPLAY_NAMES: Record<Lang, Record<string, string>> = {
  'en': { viewer: "Can view", commenter: "Can comment", editor: "Can edit", moderator: "Moderator", manager: "Full access", accessManager: "Access manager", deleter: "Deleter", sharer: "Sharer", settingsEditor: "Settings editor", admin: "Admin", member: "Member" },
  'ja': { viewer: "閲覧のみ", commenter: "コメント可", editor: "編集可", moderator: "モデレーター", manager: "フルアクセス", accessManager: "アクセス管理者", deleter: "削除担当者", sharer: "共有担当者", settingsEditor: "設定担当者", admin: "管理者", member: "メンバー" },
  'de': { viewer: "Kann ansehen", commenter: "Kann kommentieren", editor: "Kann bearbeiten", moderator: "Moderator", manager: "Vollzugriff", accessManager: "Zugriffsverwalter", deleter: "Löschverwalter", sharer: "Freigabeverwalter", settingsEditor: "Einstellungsverwalter", admin: "Administrator", member: "Mitglied" },
  'fr': { viewer: "Peut lire", commenter: "Peut commenter", editor: "Peut modifier", moderator: "Modérateur", manager: "Accès complet", accessManager: "Gestionnaire des accès", deleter: "Responsable des suppressions", sharer: "Responsable du partage", settingsEditor: "Responsable des paramètres", admin: "Administrateur", member: "Membre" },
  'es': { viewer: "Puede ver", commenter: "Puede comentar", editor: "Puede editar", moderator: "Moderador", manager: "Acceso completo", accessManager: "Gestor de acceso", deleter: "Responsable de eliminación", sharer: "Responsable de uso compartido", settingsEditor: "Responsable de configuración", admin: "Administrador", member: "Miembro" },
  'it': { viewer: "Può visualizzare", commenter: "Può commentare", editor: "Può modificare", moderator: "Moderatore", manager: "Accesso completo", accessManager: "Gestore degli accessi", deleter: "Responsabile eliminazione", sharer: "Responsabile condivisione", settingsEditor: "Responsabile impostazioni", admin: "Amministratore", member: "Membro" },
  'nl': { viewer: "Kan bekijken", commenter: "Kan reageren", editor: "Kan bewerken", moderator: "Moderator", manager: "Volledige toegang", accessManager: "Toegangsbeheerder", deleter: "Verwijderbeheerder", sharer: "Deelbeheerder", settingsEditor: "Instellingenbeheerder", admin: "Administrator", member: "Lid" },
  'pt-BR': { viewer: "Pode ver", commenter: "Pode comentar", editor: "Pode editar", moderator: "Moderador", manager: "Acesso total", accessManager: "Gerente de acesso", deleter: "Responsável por exclusões", sharer: "Responsável por compartilhamento", settingsEditor: "Responsável por configurações", admin: "Administrador", member: "Membro" },
  'ru': { viewer: "Может просматривать", commenter: "Может комментировать", editor: "Может редактировать", moderator: "Модератор", manager: "Полный доступ", accessManager: "Менеджер доступа", deleter: "Ответственный за удаление", sharer: "Ответственный за общий доступ", settingsEditor: "Ответственный за настройки", admin: "Администратор", member: "Участник" },
  'uk': { viewer: "Може переглядати", commenter: "Може коментувати", editor: "Може редагувати", moderator: "Модератор", manager: "Повний доступ", accessManager: "Менеджер доступу", deleter: "Відповідальний за видалення", sharer: "Відповідальний за спільний доступ", settingsEditor: "Відповідальний за налаштування", admin: "Адміністратор", member: "Учасник" },
  'zh-Hans': { viewer: "可查看", commenter: "可评论", editor: "可编辑", moderator: "审核员", manager: "完全访问", accessManager: "访问负责人", deleter: "删除负责人", sharer: "共享负责人", settingsEditor: "设置负责人", admin: "管理员", member: "成员" },
  'ko': { viewer: "보기 가능", commenter: "댓글 가능", editor: "편집 가능", moderator: "모더레이터", manager: "전체 권한", accessManager: "접근 관리자", deleter: "삭제 담당자", sharer: "공유 담당자", settingsEditor: "설정 담당자", admin: "관리자", member: "멤버" },
}

// Text for the server-rendered MCP consent page (apps/server/src/routes/mcp-oauth-flow.ts).
// `{name}` is the app's self-registered name, `{product}` the deployment's, and the page escapes both.
// `settingsHint` names account-screen labels, checked by apps/web/src/i18n/vocabulary-sync.test.ts.
export interface McpConsentText {
  title: string
  lead: string
  /** The app's name is self-registered and unverified. */
  nameUnverified: string
  destination: string
  /** Shown only when the browser would be sent to this computer (a loopback address). */
  localWarning: string
  permissions: string
  /** One line per scope, keyed by the scope's own name. */
  scopes: { read: string[]; write: string[] }
  /** What no connection can do. Shown for write requests. */
  never: string
  bounds: string
  settingsHint: string
  approve: string
  deny: string
}

export const MCP_CONSENT_TEXT: Record<Lang, McpConsentText> = {
  en: {
    title: 'Connect {name}?',
    lead: '{name} is asking to use {product} as you.',
    nameUnverified: 'The app chose this name itself. {product} has not verified it.',
    destination: 'If you allow it, your browser is sent to:',
    localWarning: 'This address is on your own computer. Allow it only if you started this connection yourself, from an app on this computer.',
    permissions: 'The app will be able to:',
    scopes: {
      read: ['Read the pages, comments, files and history you can see, and the names of people you can mention'],
      write: ['Create, edit, publish and move pages, move them to the trash and restore them', 'Comment, upload files and create spaces'],
    },
    never: 'It can never delete anything permanently, or change sharing or permissions.',
    bounds: 'It can only reach what you have access to.',
    settingsHint: 'You can disconnect it at any time in Account settings, under Security.',
    approve: 'Allow',
    deny: "Don't allow",
  },
  ja: {
    title: '{name} を接続しますか？',
    lead: '{name} が、あなたとして {product} を使う許可を求めています。',
    nameUnverified: 'この名前はアプリが自分で名乗っているもので、{product} は確認していません。',
    destination: '許可すると、ブラウザは次の宛先に移動します。',
    localWarning: 'この宛先は、お使いのコンピューター自身です。このコンピューターのアプリから、自分で接続を始めた場合だけ許可してください。',
    permissions: '許可すると、アプリは次のことができます。',
    scopes: {
      read: ['ページ、コメント、ファイル、履歴（あなたが見られるものだけ）と、メンションできる人の名前の閲覧'],
      write: ['ページの作成、編集、反映、移動、ゴミ箱への移動と復元', 'コメント、ファイルのアップロード、スペースの作成'],
    },
    never: '完全に削除することと、共有や権限を変えることはできません。',
    bounds: 'アプリが使えるのは、あなたがアクセスできる範囲だけです。',
    settingsHint: '接続は、アカウント設定の「セキュリティ」からいつでも解除できます。',
    approve: '許可する',
    deny: '許可しない',
  },
  de: {
    title: '{name} verbinden?',
    lead: '{name} möchte {product} in Ihrem Namen verwenden.',
    nameUnverified: 'Diesen Namen hat die App selbst gewählt. {product} hat ihn nicht überprüft.',
    destination: 'Wenn Sie zustimmen, wird Ihr Browser weitergeleitet an:',
    localWarning: 'Diese Adresse liegt auf Ihrem eigenen Computer. Stimmen Sie nur zu, wenn Sie die Verbindung selbst in einer App auf diesem Computer gestartet haben.',
    permissions: 'Die App kann dann:',
    scopes: {
      read: ['Seiten, Kommentare, Dateien und Verläufe lesen, die Sie sehen können, sowie die Namen von Personen, die Sie erwähnen können'],
      write: ['Seiten erstellen, bearbeiten, veröffentlichen und verschieben, in den Papierkorb legen und wiederherstellen', 'Kommentieren, Dateien hochladen und Bereiche erstellen'],
    },
    never: 'Sie kann nichts endgültig löschen und weder Freigaben noch Berechtigungen ändern.',
    bounds: 'Sie erreicht nur, worauf Sie selbst Zugriff haben.',
    settingsHint: 'Sie können die App jederzeit in den Kontoeinstellungen unter „Sicherheit“ trennen.',
    approve: 'Zulassen',
    deny: 'Nicht zulassen',
  },
  fr: {
    title: 'Connecter {name} ?',
    lead: '{name} demande à utiliser {product} en votre nom.',
    nameUnverified: "L'application a choisi ce nom elle-même. {product} ne l'a pas vérifié.",
    destination: 'Si vous acceptez, votre navigateur sera redirigé vers :',
    localWarning: "Cette adresse se trouve sur votre propre ordinateur. N'acceptez que si vous avez lancé cette connexion vous-même, depuis une application de cet ordinateur.",
    permissions: "L'application pourra :",
    scopes: {
      read: ["Lire les pages, commentaires, fichiers et l'historique que vous pouvez voir, ainsi que les noms des personnes que vous pouvez mentionner"],
      write: ['Créer, modifier, publier et déplacer des pages, les mettre à la corbeille et les restaurer', 'Commenter, importer des fichiers et créer des espaces'],
    },
    never: 'Elle ne pourra jamais supprimer définitivement, ni modifier le partage ou les autorisations.',
    bounds: "Elle n'accède qu'à ce à quoi vous avez accès.",
    settingsHint: 'Vous pouvez la déconnecter à tout moment dans les Paramètres du compte, rubrique « Sécurité ».',
    approve: 'Autoriser',
    deny: 'Ne pas autoriser',
  },
  es: {
    title: '¿Conectar {name}?',
    lead: '{name} solicita usar {product} en tu nombre.',
    nameUnverified: 'La propia aplicación eligió este nombre. {product} no lo ha verificado.',
    destination: 'Si lo permites, tu navegador se dirigirá a:',
    localWarning: 'Esta dirección está en tu propio ordenador. Permítelo solo si tú iniciaste esta conexión desde una aplicación de este ordenador.',
    permissions: 'La aplicación podrá:',
    scopes: {
      read: ['Leer las páginas, los comentarios, los archivos y el historial que puedes ver, y los nombres de las personas que puedes mencionar'],
      write: ['Crear, editar, publicar y mover páginas, enviarlas a la papelera y restaurarlas', 'Comentar, subir archivos y crear espacios'],
    },
    never: 'Nunca podrá eliminar nada de forma definitiva ni cambiar el uso compartido o los permisos.',
    bounds: 'Solo puede llegar a lo que tú tienes acceso.',
    settingsHint: 'Puedes desconectarla cuando quieras en Configuración de la cuenta, en «Seguridad».',
    approve: 'Permitir',
    deny: 'No permitir',
  },
  it: {
    title: 'Connettere {name}?',
    lead: '{name} chiede di usare {product} a tuo nome.',
    nameUnverified: "Questo nome è stato scelto dall'app stessa. {product} non lo ha verificato.",
    destination: 'Se consenti, il browser verrà indirizzato a:',
    localWarning: "Questo indirizzo si trova sul tuo computer. Consenti solo se hai avviato tu questa connessione da un'app su questo computer.",
    permissions: "L'app potrà:",
    scopes: {
      read: ['Leggere le pagine, i commenti, i file e la cronologia che puoi vedere, e i nomi delle persone che puoi menzionare'],
      write: ['Creare, modificare, pubblicare e spostare pagine, metterle nel cestino e ripristinarle', 'Commentare, caricare file e creare spazi'],
    },
    never: 'Non potrà mai eliminare nulla definitivamente né modificare la condivisione o i permessi.',
    bounds: 'Può raggiungere solo ciò a cui hai accesso tu.',
    settingsHint: 'Puoi scollegarla in qualsiasi momento in Impostazioni account, nella sezione «Sicurezza».',
    approve: 'Consenti',
    deny: 'Non consentire',
  },
  nl: {
    title: '{name} verbinden?',
    lead: '{name} vraagt om {product} namens jou te gebruiken.',
    nameUnverified: 'De app heeft deze naam zelf gekozen. {product} heeft de naam niet gecontroleerd.',
    destination: 'Als je dit toestaat, gaat je browser naar:',
    localWarning: 'Dit adres staat op je eigen computer. Sta dit alleen toe als je deze verbinding zelf hebt gestart vanuit een app op deze computer.',
    permissions: 'De app kan dan:',
    scopes: {
      read: ["De pagina's, opmerkingen, bestanden en geschiedenis lezen die jij kunt zien, en de namen van personen die je kunt vermelden"],
      write: ["Pagina's maken, bewerken, publiceren en verplaatsen, naar de prullenbak verplaatsen en herstellen", 'Reageren, bestanden uploaden en ruimtes aanmaken'],
    },
    never: 'De app kan nooit iets definitief verwijderen en kan delen of rechten niet wijzigen.',
    bounds: 'De app kan alleen bij wat jij kunt openen.',
    settingsHint: 'Je kunt de app op elk moment loskoppelen in Accountinstellingen, onder ‘Beveiliging’.',
    approve: 'Toestaan',
    deny: 'Niet toestaan',
  },
  'pt-BR': {
    title: 'Conectar {name}?',
    lead: '{name} está pedindo para usar o {product} em seu nome.',
    nameUnverified: 'O próprio aplicativo escolheu esse nome. O {product} não o verificou.',
    destination: 'Se você permitir, seu navegador será direcionado para:',
    localWarning: 'Este endereço fica no seu próprio computador. Permita apenas se você mesmo iniciou esta conexão em um aplicativo deste computador.',
    permissions: 'O aplicativo poderá:',
    scopes: {
      read: ['Ler as páginas, os comentários, os arquivos e o histórico que você pode ver, e os nomes das pessoas que você pode mencionar'],
      write: ['Criar, editar, publicar e mover páginas, enviá-las para a lixeira e restaurá-las', 'Comentar, enviar arquivos e criar espaços'],
    },
    never: 'Ele nunca poderá excluir nada permanentemente nem alterar o compartilhamento ou as permissões.',
    bounds: 'Ele só alcança o que você pode acessar.',
    settingsHint: 'Você pode desconectá-lo a qualquer momento em Configurações da conta, na seção “Segurança”.',
    approve: 'Permitir',
    deny: 'Não permitir',
  },
  ru: {
    title: 'Подключить {name}?',
    lead: '{name} запрашивает разрешение использовать {product} от вашего имени.',
    nameUnverified: 'Приложение само выбрало это название. {product} его не проверял.',
    destination: 'Если вы разрешите доступ, браузер перейдёт по адресу:',
    localWarning: 'Этот адрес находится на вашем компьютере. Разрешайте доступ, только если вы сами начали подключение из приложения на этом компьютере.',
    permissions: 'Приложение сможет:',
    scopes: {
      read: ['Читать доступные вам страницы, комментарии, файлы и историю, а также видеть имена людей, которых вы можете упомянуть'],
      write: ['Создавать, редактировать, публиковать и перемещать страницы, отправлять их в корзину и восстанавливать', 'Комментировать, загружать файлы и создавать пространства'],
    },
    never: 'Оно никогда не сможет удалить что-либо навсегда или изменить общий доступ и права.',
    bounds: 'Ему доступно только то, к чему есть доступ у вас.',
    settingsHint: 'Отключить приложение можно в любой момент: Настройки учётной записи, раздел «Безопасность».',
    approve: 'Разрешить',
    deny: 'Не разрешать',
  },
  uk: {
    title: 'Підключити {name}?',
    lead: '{name} просить дозволу використовувати {product} від вашого імені.',
    nameUnverified: 'Застосунок сам обрав цю назву. {product} її не перевіряв.',
    destination: 'Якщо ви дозволите доступ, браузер перейде за адресою:',
    localWarning: "Ця адреса розташована на вашому комп'ютері. Дозволяйте доступ, лише якщо ви самі почали підключення із застосунку на цьому комп'ютері.",
    permissions: 'Застосунок зможе:',
    scopes: {
      read: ['Читати доступні вам сторінки, коментарі, файли та історію, а також бачити імена людей, яких ви можете згадати'],
      write: ['Створювати, редагувати, публікувати й переміщувати сторінки, надсилати їх у кошик і відновлювати', 'Коментувати, завантажувати файли та створювати простори'],
    },
    never: 'Він ніколи не зможе видалити щось назавжди або змінити спільний доступ чи права.',
    bounds: 'Йому доступне лише те, до чого маєте доступ ви.',
    settingsHint: 'Відключити застосунок можна будь-коли: Налаштування облікового запису, розділ «Безпека».',
    approve: 'Дозволити',
    deny: 'Не дозволяти',
  },
  'zh-Hans': {
    title: '要连接 {name} 吗？',
    lead: '{name} 请求以你的身份使用 {product}。',
    nameUnverified: '此名称由应用自行填写，{product} 未经核实。',
    destination: '如果允许，浏览器将转到：',
    localWarning: '此地址位于你自己的电脑上。仅当你本人从这台电脑上的应用发起了此次连接时，才应允许。',
    permissions: '该应用将可以：',
    scopes: {
      read: ['读取你能看到的页面、评论、文件和历史记录，以及你可以提及的人的姓名'],
      write: ['创建、编辑、发布和移动页面，将页面移至回收站及恢复', '发表评论、上传文件和创建空间'],
    },
    never: '它永远无法彻底删除任何内容，也无法更改共享或权限。',
    bounds: '它只能访问你有权访问的内容。',
    settingsHint: '你可以随时在“账户设置”的“安全”中断开连接。',
    approve: '允许',
    deny: '不允许',
  },
  ko: {
    title: '{name}을(를) 연결할까요?',
    lead: '{name}이(가) 회원님을 대신해 {product}을(를) 사용할 수 있도록 허용해 달라고 요청합니다.',
    nameUnverified: '이 이름은 앱이 직접 정한 것이며 {product}에서 확인하지 않았습니다.',
    destination: '허용하면 브라우저가 다음 주소로 이동합니다.',
    localWarning: '이 주소는 사용 중인 컴퓨터입니다. 이 컴퓨터의 앱에서 직접 연결을 시작한 경우에만 허용하세요.',
    permissions: '허용하면 앱이 다음 작업을 할 수 있습니다.',
    scopes: {
      read: ['볼 수 있는 페이지, 댓글, 파일, 기록 읽기 및 멘션할 수 있는 사람의 이름 보기'],
      write: ['페이지 만들기, 편집, 게시, 이동, 휴지통으로 이동 및 복원', '댓글 작성, 파일 업로드, 스페이스 만들기'],
    },
    never: '영구 삭제나 공유 및 권한 변경은 절대 할 수 없습니다.',
    bounds: '회원님이 접근할 수 있는 범위만 사용할 수 있습니다.',
    settingsHint: '언제든지 계정 설정의 ‘보안’에서 연결을 해제할 수 있습니다.',
    approve: '허용',
    deny: '허용 안 함',
  },
}
