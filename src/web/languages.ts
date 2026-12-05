/**
 * The languages the demo offers. One record per language holds everything the
 * visitor hears before any model is involved — the greeting and the opener
 * chips — together with the code the speech recognizer takes and the English
 * name the agent is told to answer in. Keeping them in one table is what makes
 * the language deterministic: nothing guesses it from the audio.
 *
 * Every code here is supported by the transcription model and by Eleven Flash
 * v2.5 (32 languages, the 29 multilingual-v2 ones plus Hungarian, Norwegian
 * and Vietnamese). Adding a language means adding a row, not another branch.
 */
/**
 * The words of the panel itself, in one language: the state line, the controls
 * and the cards around the conversation. Nothing here reaches the model — these
 * are the only strings a visitor reads without asking anything, so they follow
 * the chosen language and nothing else.
 */
export type UiStrings = {
  /** The video pill: the CRM is being streamed right now. */
  live: string;
  connecting: string;
  reconnecting: string;
  waiting: string;
  disconnected: string;
  /** The line under "Assistant". */
  ready: string;
  finished: string;
  paused: string;
  speaking: string;
  hearing: string;
  working: string;
  listening: string;
  micOff: string;
  assistant: string;
  /** The avatar is the voice switch, so its title says which way it goes. */
  voiceOn: string;
  voiceOff: string;
  pause: string;
  resume: string;
  end: string;
  endTitle: string;
  ask: string;
  askPaused: string;
  micListening: string;
  micPaused: string;
  micNone: string;
  micQueued: string;
  micSent: string;
  micHearing: string;
  introTitle: string;
  introText: string;
  language: string;
  start: string;
  introFine: string;
  thanks: string;
  done: string;
  startAgain: string;
};

export type Language = {
  /** ISO 639-1, as the speech recognizer and the voice model take it. */
  code: string;
  /** Shown in the selector, in the language itself. */
  label: string;
  /** Named in the system prompt; English so the model cannot misread it. */
  name: string;
  /** ElevenLabs voice, from the 21 the model publishes through OpenRouter. */
  voice: string;
  greeting: string;
  openers: [string, string, string];
  ui: UiStrings;
};

export const LANGUAGES: Language[] = [
  {
    code: "en",
    voice: "sarah",
    label: "English",
    name: "English",
    greeting:
      "Hi, I'm the EspoCRM demo agent. I can open sections, find records, fill in forms, or answer questions about the page.",
    openers: ["What is this page?", "Create a contact", "What can you do?"],
    ui: {
      live: "live",
      connecting: "connecting…",
      reconnecting: "reconnecting",
      waiting: "waiting for browser",
      disconnected: "disconnected — reconnecting",
      ready: "ready when you are",
      finished: "demo finished",
      paused: "paused",
      speaking: "speaking",
      hearing: "hearing you…",
      working: "working on it…",
      listening: "listening",
      micOff: "mic off — you can type",
      assistant: "Assistant",
      voiceOn: "Voice on — click to mute",
      voiceOff: "Voice off — click to hear the agent again",
      pause: "Pause — stop listening and speaking",
      resume: "Resume — listen and speak again",
      end: "End",
      endTitle: "End the demo",
      ask: "Ask, or say what to do…",
      askPaused: "paused — press play to resume",
      micListening: "Listening — Pause stops it",
      micPaused: "Paused — press Resume to listen",
      micNone: "no microphone — type instead",
      micQueued: "queued until this turn ends",
      micSent: "sent, transcribing…",
      micHearing: "hearing…",
      introTitle: "Talk to the EspoCRM agent",
      introText:
        "It drives the real app on the left: opens sections, finds records, fills forms, and answers from the live page.",
      language: "Language",
      start: "Start",
      introFine: "Your microphone is used for the conversation. Audio is sent to OpenRouter for transcription.",
      thanks: "Thanks for your time",
      done: "That is the end of the demo.",
      startAgain: "Start again",
    },
  },
  {
    code: "de",
    voice: "matilda",
    label: "Deutsch",
    name: "German",
    greeting:
      "Hallo, ich bin der EspoCRM-Demo-Agent. Ich kann Bereiche öffnen, Datensätze finden, Formulare ausfüllen oder Fragen zur Seite beantworten.",
    openers: ["Was ist diese Seite?", "Einen Kontakt erstellen", "Was kannst du?"],
    ui: {
      live: "live",
      connecting: "verbinde…",
      reconnecting: "verbinde neu",
      waiting: "warte auf Browser",
      disconnected: "getrennt — verbinde neu",
      ready: "bereit, wenn du es bist",
      finished: "Demo beendet",
      paused: "pausiert",
      speaking: "spricht",
      hearing: "höre zu…",
      working: "arbeite daran…",
      listening: "hört zu",
      micOff: "Mikrofon aus — du kannst tippen",
      assistant: "Assistent",
      voiceOn: "Stimme an — klicken zum Stummschalten",
      voiceOff: "Stimme aus — klicken, um den Agenten wieder zu hören",
      pause: "Pause — Hören und Sprechen stoppen",
      resume: "Weiter — wieder hören und sprechen",
      end: "Beenden",
      endTitle: "Demo beenden",
      ask: "Fragen oder sagen, was zu tun ist…",
      askPaused: "pausiert — zum Fortsetzen abspielen",
      micListening: "Hört zu — Pause stoppt es",
      micPaused: "Pausiert — Weiter drücken zum Zuhören",
      micNone: "kein Mikrofon — tippe stattdessen",
      micQueued: "wartet, bis dieser Schritt endet",
      micSent: "gesendet, transkribiere…",
      micHearing: "höre…",
      introTitle: "Sprich mit dem EspoCRM-Agenten",
      introText:
        "Er steuert die echte App links: öffnet Bereiche, findet Datensätze, füllt Formulare aus und antwortet aus der Live-Seite.",
      language: "Sprache",
      start: "Start",
      introFine: "Dein Mikrofon wird für das Gespräch genutzt. Audio geht zur Transkription an OpenRouter.",
      thanks: "Danke für deine Zeit",
      done: "Das war das Ende der Demo.",
      startAgain: "Neu starten",
    },
  },
  {
    code: "fr",
    voice: "lily",
    label: "Français",
    name: "French",
    greeting:
      "Bonjour, je suis l'agent de démonstration EspoCRM. Je peux ouvrir des sections, trouver des enregistrements, remplir des formulaires ou répondre à des questions sur la page.",
    openers: ["Qu'est-ce que cette page ?", "Créer un contact", "Que sais-tu faire ?"],
    ui: {
      live: "en direct",
      connecting: "connexion…",
      reconnecting: "reconnexion",
      waiting: "en attente du navigateur",
      disconnected: "déconnecté — reconnexion",
      ready: "prêt quand vous l'êtes",
      finished: "démo terminée",
      paused: "en pause",
      speaking: "parle",
      hearing: "je vous écoute…",
      working: "en cours…",
      listening: "à l'écoute",
      micOff: "micro coupé — vous pouvez écrire",
      assistant: "Assistant",
      voiceOn: "Voix active — cliquer pour couper",
      voiceOff: "Voix coupée — cliquer pour réentendre l'agent",
      pause: "Pause — arrêter l'écoute et la parole",
      resume: "Reprendre — réécouter et parler",
      end: "Terminer",
      endTitle: "Terminer la démo",
      ask: "Posez une question ou dites quoi faire…",
      askPaused: "en pause — appuyez sur lecture pour reprendre",
      micListening: "À l'écoute — Pause l'arrête",
      micPaused: "En pause — Reprendre pour écouter",
      micNone: "pas de micro — tapez à la place",
      micQueued: "en attente de la fin de ce tour",
      micSent: "envoyé, transcription…",
      micHearing: "j'écoute…",
      introTitle: "Parlez à l'agent EspoCRM",
      introText:
        "Il pilote la vraie application à gauche : ouvre des sections, trouve des enregistrements, remplit des formulaires et répond depuis la page en direct.",
      language: "Langue",
      start: "Démarrer",
      introFine: "Votre micro sert à la conversation. L'audio est envoyé à OpenRouter pour la transcription.",
      thanks: "Merci de votre temps",
      done: "C'est la fin de la démo.",
      startAgain: "Recommencer",
    },
  },
  {
    code: "es",
    voice: "alice",
    label: "Español",
    name: "Spanish",
    greeting:
      "Hola, soy el agente de demostración de EspoCRM. Puedo abrir secciones, buscar registros, rellenar formularios o responder preguntas sobre la página.",
    openers: ["¿Qué es esta página?", "Crear un contacto", "¿Qué puedes hacer?"],
    ui: {
      live: "en vivo",
      connecting: "conectando…",
      reconnecting: "reconectando",
      waiting: "esperando al navegador",
      disconnected: "desconectado — reconectando",
      ready: "listo cuando quieras",
      finished: "demo terminada",
      paused: "en pausa",
      speaking: "hablando",
      hearing: "te escucho…",
      working: "trabajando en ello…",
      listening: "escuchando",
      micOff: "micrófono apagado — puedes escribir",
      assistant: "Asistente",
      voiceOn: "Voz activada — clic para silenciar",
      voiceOff: "Voz desactivada — clic para volver a oír al agente",
      pause: "Pausa — detener escucha y voz",
      resume: "Reanudar — volver a escuchar y hablar",
      end: "Terminar",
      endTitle: "Terminar la demo",
      ask: "Pregunta o di qué hacer…",
      askPaused: "en pausa — pulsa reproducir para continuar",
      micListening: "Escuchando — Pausa lo detiene",
      micPaused: "En pausa — pulsa Reanudar para escuchar",
      micNone: "sin micrófono — escribe en su lugar",
      micQueued: "en cola hasta que termine este turno",
      micSent: "enviado, transcribiendo…",
      micHearing: "escuchando…",
      introTitle: "Habla con el agente de EspoCRM",
      introText:
        "Controla la app real de la izquierda: abre secciones, busca registros, rellena formularios y responde desde la página en vivo.",
      language: "Idioma",
      start: "Empezar",
      introFine: "Tu micrófono se usa para la conversación. El audio se envía a OpenRouter para transcribirlo.",
      thanks: "Gracias por tu tiempo",
      done: "Este es el final de la demo.",
      startAgain: "Empezar de nuevo",
    },
  },
  {
    code: "it",
    voice: "bella",
    label: "Italiano",
    name: "Italian",
    greeting:
      "Ciao, sono l'agente demo di EspoCRM. Posso aprire sezioni, trovare record, compilare moduli o rispondere a domande sulla pagina.",
    openers: ["Che cos'è questa pagina?", "Crea un contatto", "Cosa sai fare?"],
    ui: {
      live: "in diretta",
      connecting: "connessione…",
      reconnecting: "riconnessione",
      waiting: "attendo il browser",
      disconnected: "disconnesso — riconnessione",
      ready: "pronto quando vuoi",
      finished: "demo terminata",
      paused: "in pausa",
      speaking: "sta parlando",
      hearing: "ti ascolto…",
      working: "ci sto lavorando…",
      listening: "in ascolto",
      micOff: "microfono spento — puoi scrivere",
      assistant: "Assistente",
      voiceOn: "Voce attiva — clic per disattivare",
      voiceOff: "Voce disattivata — clic per riascoltare l'agente",
      pause: "Pausa — ferma ascolto e voce",
      resume: "Riprendi — ascolta e parla di nuovo",
      end: "Termina",
      endTitle: "Termina la demo",
      ask: "Chiedi o di' cosa fare…",
      askPaused: "in pausa — premi play per riprendere",
      micListening: "In ascolto — Pausa lo ferma",
      micPaused: "In pausa — premi Riprendi per ascoltare",
      micNone: "nessun microfono — scrivi invece",
      micQueued: "in coda fino alla fine di questo turno",
      micSent: "inviato, trascrivo…",
      micHearing: "ascolto…",
      introTitle: "Parla con l'agente EspoCRM",
      introText:
        "Guida l'app reale a sinistra: apre sezioni, trova record, compila moduli e risponde dalla pagina live.",
      language: "Lingua",
      start: "Inizia",
      introFine: "Il microfono serve per la conversazione. L'audio va a OpenRouter per la trascrizione.",
      thanks: "Grazie per il tuo tempo",
      done: "Questa è la fine della demo.",
      startAgain: "Ricomincia",
    },
  },
  {
    code: "nl",
    voice: "jessica",
    label: "Nederlands",
    name: "Dutch",
    greeting:
      "Hallo, ik ben de EspoCRM-demoagent. Ik kan secties openen, records vinden, formulieren invullen of vragen over de pagina beantwoorden.",
    openers: ["Wat is deze pagina?", "Een contact aanmaken", "Wat kun je?"],
    ui: {
      live: "live",
      connecting: "verbinden…",
      reconnecting: "opnieuw verbinden",
      waiting: "wachten op browser",
      disconnected: "verbinding weg — opnieuw verbinden",
      ready: "klaar wanneer jij het bent",
      finished: "demo afgelopen",
      paused: "gepauzeerd",
      speaking: "spreekt",
      hearing: "ik luister…",
      working: "bezig…",
      listening: "luistert",
      micOff: "microfoon uit — je kunt typen",
      assistant: "Assistent",
      voiceOn: "Stem aan — klik om te dempen",
      voiceOff: "Stem uit — klik om de agent weer te horen",
      pause: "Pauze — stop met luisteren en spreken",
      resume: "Hervatten — weer luisteren en spreken",
      end: "Stoppen",
      endTitle: "Demo stoppen",
      ask: "Vraag iets of zeg wat te doen…",
      askPaused: "gepauzeerd — druk op afspelen om door te gaan",
      micListening: "Luistert — Pauze stopt het",
      micPaused: "Gepauzeerd — druk op Hervatten om te luisteren",
      micNone: "geen microfoon — typ in plaats daarvan",
      micQueued: "in de wachtrij tot deze beurt klaar is",
      micSent: "verzonden, transcriberen…",
      micHearing: "luisteren…",
      introTitle: "Praat met de EspoCRM-agent",
      introText:
        "Hij bestuurt de echte app links: opent secties, vindt records, vult formulieren in en antwoordt vanaf de live pagina.",
      language: "Taal",
      start: "Start",
      introFine: "Je microfoon wordt voor het gesprek gebruikt. Audio gaat naar OpenRouter voor transcriptie.",
      thanks: "Bedankt voor je tijd",
      done: "Dit is het einde van de demo.",
      startAgain: "Opnieuw starten",
    },
  },
  {
    code: "pl",
    voice: "laura",
    label: "Polski",
    name: "Polish",
    greeting:
      "Cześć, jestem agentem demonstracyjnym EspoCRM. Mogę otwierać sekcje, znajdować rekordy, wypełniać formularze lub odpowiadać na pytania o stronę.",
    openers: ["Co to za strona?", "Utwórz kontakt", "Co potrafisz?"],
    ui: {
      live: "na żywo",
      connecting: "łączenie…",
      reconnecting: "ponowne łączenie",
      waiting: "czekam na przeglądarkę",
      disconnected: "rozłączono — ponowne łączenie",
      ready: "gotowe, gdy chcesz",
      finished: "demo zakończone",
      paused: "wstrzymane",
      speaking: "mówi",
      hearing: "słucham…",
      working: "pracuję nad tym…",
      listening: "słucha",
      micOff: "mikrofon wyłączony — możesz pisać",
      assistant: "Asystent",
      voiceOn: "Głos włączony — kliknij, aby wyciszyć",
      voiceOff: "Głos wyłączony — kliknij, aby znów słyszeć agenta",
      pause: "Pauza — zatrzymaj słuchanie i mowę",
      resume: "Wznów — słuchaj i mów dalej",
      end: "Zakończ",
      endTitle: "Zakończ demo",
      ask: "Zapytaj albo powiedz, co zrobić…",
      askPaused: "wstrzymane — naciśnij odtwarzanie, aby wznowić",
      micListening: "Słucha — Pauza to zatrzyma",
      micPaused: "Wstrzymane — naciśnij Wznów, aby słuchać",
      micNone: "brak mikrofonu — pisz zamiast tego",
      micQueued: "w kolejce do końca tej tury",
      micSent: "wysłano, transkrybuję…",
      micHearing: "słucham…",
      introTitle: "Porozmawiaj z agentem EspoCRM",
      introText:
        "Steruje prawdziwą aplikacją po lewej: otwiera sekcje, znajduje rekordy, wypełnia formularze i odpowiada z żywej strony.",
      language: "Język",
      start: "Start",
      introFine: "Mikrofon służy do rozmowy. Dźwięk trafia do OpenRouter w celu transkrypcji.",
      thanks: "Dziękuję za czas",
      done: "To koniec demo.",
      startAgain: "Zacznij od nowa",
    },
  },
  {
    code: "ru",
    voice: "river",
    label: "Русский",
    name: "Russian",
    greeting:
      "Здравствуйте, я демо-агент EspoCRM. Я могу открывать разделы, находить записи, заполнять формы и отвечать на вопросы о странице.",
    openers: ["Что это за страница?", "Создать контакт", "Что ты умеешь?"],
    ui: {
      live: "в эфире",
      connecting: "подключение…",
      reconnecting: "переподключение",
      waiting: "жду браузер",
      disconnected: "нет связи — переподключаюсь",
      ready: "готов, когда вы готовы",
      finished: "демо завершено",
      paused: "пауза",
      speaking: "говорю",
      hearing: "слушаю вас…",
      working: "работаю…",
      listening: "слушаю",
      micOff: "микрофон выключен — можно печатать",
      assistant: "Ассистент",
      voiceOn: "Голос включён — нажмите, чтобы выключить",
      voiceOff: "Голос выключен — нажмите, чтобы снова слышать агента",
      pause: "Пауза — остановить слушание и речь",
      resume: "Продолжить — снова слушать и говорить",
      end: "Завершить",
      endTitle: "Завершить демо",
      ask: "Спросите или скажите, что сделать…",
      askPaused: "пауза — нажмите воспроизведение, чтобы продолжить",
      micListening: "Слушаю — пауза остановит",
      micPaused: "Пауза — нажмите «Продолжить», чтобы слушать",
      micNone: "нет микрофона — печатайте",
      micQueued: "в очереди до конца этого хода",
      micSent: "отправлено, расшифровываю…",
      micHearing: "слушаю…",
      introTitle: "Поговорите с агентом EspoCRM",
      introText:
        "Он управляет настоящим приложением слева: открывает разделы, находит записи, заполняет формы и отвечает по живой странице.",
      language: "Язык",
      start: "Начать",
      introFine: "Микрофон используется для разговора. Аудио отправляется в OpenRouter на расшифровку.",
      thanks: "Спасибо за ваше время",
      done: "Это конец демонстрации.",
      startAgain: "Начать заново",
    },
  },
];

export const DEFAULT_LANGUAGE = LANGUAGES[0]!;

/** "de-DE" and "DE" both mean German; an unknown code falls back to English. */
export function languageFor(code: unknown): Language {
  if (typeof code !== "string") return DEFAULT_LANGUAGE;
  const short = code.toLowerCase().split(/[-_]/)[0];
  return LANGUAGES.find((language) => language.code === short) ?? DEFAULT_LANGUAGE;
}
