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
  /** Every demo slot is taken; one button offers another try. */
  busyTitle: string;
  busyText: string;
  retry: string;
  /** The line under "Assistant". */
  ready: string;
  finished: string;
  paused: string;
  speaking: string;
  hearing: string;
  working: string;
  listening: string;
  /** The line is in the server's hands: transcribed, then run. */
  transcribing: string;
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
  /** One line in the chat when the conversation is paused, with a Resume chip. */
  pausedHint: string;
  micListening: string;
  micPaused: string;
  micNone: string;
  micQueued: string;
  micSent: string;
  micHearing: string;
  /** An error row: the microphone could not be opened at all. */
  micUnavailable: string;
  /** The pill: the picture cannot be decoded, or the browser is coming back. */
  videoUnsupported: string;
  restarting: string;
  restartFailed: string;
  introBadge: string;
  introTitle: string;
  introText: string;
  language: string;
  start: string;
  introFine: string;
  thanks: string;
  done: string;
  startAgain: string;
};

/**
 * Every sentence the demo says to a visitor on its own, without the model: a
 * refusal, a limit, a missing microphone. English until each language has its
 * own line — a Russian chat that answers a Russian question with an English
 * refusal reads as a broken demo.
 */
export type Notice =
  | "notRunning"
  | "anotherVisitor"
  | "agentOff"
  | "stillWorking"
  | "voiceBudget"
  | "tooManyTurns"
  | "speechOff"
  | "speechFailed"
  | "sttOff"
  | "sttBudget"
  | "sttBusy"
  | "recordingTooLong"
  | "heardNothing"
  | "sttFailed"
  | "turnFailed";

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
  /** What the server says in the chat when the model is not the one speaking. */
  notice: Record<Notice, string>;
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
    notice: {
      notRunning: 'the demo is not running — press Start',
      anotherVisitor: 'another visitor is driving this browser',
      agentOff: 'the agent is off right now — nothing can answer',
      stillWorking: 'still working on the previous line',
      voiceBudget: "the demo's budget for today is used up — thanks for trying it",
      tooManyTurns: 'too many turns in a minute; wait a moment',
      speechOff: 'the voice is off right now; the answers are in the chat',
      speechFailed: 'the answer could not be spoken; it is in the chat',
      sttOff: 'speech input is off right now — type the line instead',
      sttBudget: 'speech input for this demo is used up — type the line instead',
      sttBusy: 'still transcribing the previous line; say it again in a moment',
      recordingTooLong: 'that recording is too long; keep it under a minute',
      heardNothing: 'nothing was heard in that line — try again',
      sttFailed: 'that line could not be transcribed — try again',
      turnFailed: 'the answer failed; say the line again',
    },
    ui: {
      live: "live",
      connecting: "connecting…",
      reconnecting: "reconnecting",
      waiting: "waiting for browser",
      disconnected: "disconnected — reconnecting",
      busyTitle: "All demos are busy",
      busyText: "All five demos are running right now. This page will take the next free slot on its own.",
      retry: "Try again",
      ready: "ready when you are",
      finished: "demo finished",
      paused: "paused",
      speaking: "speaking",
      hearing: "hearing you…",
      working: "working on it…",
      listening: "listening",
      transcribing: "transcribing…",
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
      pausedHint: "paused — press Resume to continue",
      micListening: "Listening — Pause stops it",
      micPaused: "Paused — press Resume to listen",
      micNone: "no microphone — type instead",
      micUnavailable: "the microphone is not available — you can type instead",
      videoUnsupported: "this browser cannot show the live picture",
      restarting: "restarting the browser…",
      restartFailed: "reload the page to continue",
      micQueued: "queued until this turn ends",
      micSent: "sent, transcribing…",
      micHearing: "hearing…",
      introBadge: "Live demo",
      introTitle: "Talk to the EspoCRM agent",
      introText:
        "It drives the real EspoCRM: opens sections, finds records, fills forms and answers from the screen.",
      language: "Language",
      start: "Start",
      introFine: "A demo: nothing you say is stored. Your voice is transcribed by a speech model only to answer you.",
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
    notice: {
      notRunning: 'die Demo läuft nicht — klicken Sie auf „Start“',
      anotherVisitor: 'ein anderer Besucher steuert gerade diesen Browser',
      agentOff: 'der Agent ist gerade aus — niemand kann antworten',
      stillWorking: 'ich arbeite noch an der letzten Zeile',
      voiceBudget: 'das Tagesbudget der Demo ist aufgebraucht — danke fürs Ausprobieren',
      tooManyTurns: 'zu viele Zeilen in einer Minute — einen Moment bitte',
      speechOff: 'die Stimme ist gerade aus; die Antworten stehen im Chat',
      speechFailed: 'die Antwort konnte nicht gesprochen werden; sie steht im Chat',
      sttOff: 'die Spracherkennung ist gerade aus — schreiben Sie die Zeile',
      sttBudget: 'die Spracherkennung dieser Demo ist aufgebraucht — schreiben Sie die Zeile',
      sttBusy: 'die letzte Zeile wird noch transkribiert; sagen Sie sie gleich noch einmal',
      recordingTooLong: 'die Aufnahme ist zu lang; halten Sie sie unter einer Minute',
      heardNothing: 'in dieser Zeile war nichts zu hören — versuchen Sie es noch einmal',
      sttFailed: 'diese Zeile konnte nicht transkribiert werden — versuchen Sie es noch einmal',
      turnFailed: 'die Antwort ist fehlgeschlagen; sagen Sie die Zeile noch einmal',
    },
    ui: {
      live: "live",
      connecting: "verbinde…",
      reconnecting: "verbinde neu",
      waiting: "warte auf Browser",
      disconnected: "getrennt — verbinde neu",
      busyTitle: "Alle Demos sind belegt",
      busyText: "Alle fünf Demos laufen gerade. Diese Seite übernimmt automatisch den nächsten freien Platz.",
      retry: "Nochmal versuchen",
      ready: "bereit, wenn du es bist",
      finished: "Demo beendet",
      paused: "pausiert",
      speaking: "spricht",
      hearing: "höre zu…",
      working: "arbeite daran…",
      listening: "hört zu",
      transcribing: "transkribiere…",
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
      pausedHint: "pausiert — zum Fortsetzen Resume drücken",
      micListening: "Hört zu — Pause stoppt es",
      micPaused: "Pausiert — Weiter drücken zum Zuhören",
      micNone: "kein Mikrofon — tippe stattdessen",
      micUnavailable: "das Mikrofon ist nicht verfügbar — du kannst tippen",
      videoUnsupported: "dieser Browser kann das Live-Bild nicht anzeigen",
      restarting: "Browser wird neu gestartet…",
      restartFailed: "lade die Seite neu, um fortzufahren",
      micQueued: "wartet, bis dieser Schritt endet",
      micSent: "gesendet, transkribiere…",
      micHearing: "höre…",
      introBadge: "Live-Demo",
      introTitle: "Sprich mit dem EspoCRM-Agenten",
      introText:
        "Er steuert das echte EspoCRM: öffnet Bereiche, findet Datensätze, füllt Formulare und antwortet anhand des Bildschirms.",
      language: "Sprache",
      start: "Start",
      introFine: "Das ist eine Demo: nichts, was du sagst, wird gespeichert. Deine Stimme wird nur zur Antwort transkribiert.",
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
    notice: {
      notRunning: "la démo n'est pas lancée — cliquez sur « Démarrer »",
      anotherVisitor: 'un autre visiteur pilote ce navigateur',
      agentOff: "l'agent est éteint pour le moment — personne ne peut répondre",
      stillWorking: 'je travaille encore sur la ligne précédente',
      voiceBudget: "le budget du jour pour la démo est épuisé — merci d'avoir essayé",
      tooManyTurns: 'trop de lignes en une minute — patientez un instant',
      speechOff: 'la voix est coupée pour le moment ; les réponses sont dans le chat',
      speechFailed: "la réponse n'a pas pu être dite ; elle est dans le chat",
      sttOff: 'la reconnaissance vocale est coupée — écrivez la ligne',
      sttBudget: 'la reconnaissance vocale de cette démo est épuisée — écrivez la ligne',
      sttBusy: 'je transcris encore la ligne précédente ; répétez dans un instant',
      recordingTooLong: "l'enregistrement est trop long ; restez sous une minute",
      heardNothing: "je n'ai rien entendu dans cette ligne — réessayez",
      sttFailed: "cette ligne n'a pas pu être transcrite — réessayez",
      turnFailed: 'la réponse a échoué ; répétez la ligne',
    },
    ui: {
      live: "en direct",
      connecting: "connexion…",
      reconnecting: "reconnexion",
      waiting: "en attente du navigateur",
      disconnected: "déconnecté — reconnexion",
      busyTitle: "Toutes les démos sont occupées",
      busyText: "Les cinq démos sont en cours. Cette page prendra automatiquement la prochaine place libre.",
      retry: "Réessayer",
      ready: "prêt quand vous l'êtes",
      finished: "démo terminée",
      paused: "en pause",
      speaking: "parle",
      hearing: "je vous écoute…",
      working: "en cours…",
      listening: "à l'écoute",
      transcribing: "transcription…",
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
      pausedHint: "en pause — appuyez sur Resume pour continuer",
      micListening: "À l'écoute — Pause l'arrête",
      micPaused: "En pause — Reprendre pour écouter",
      micNone: "pas de micro — tapez à la place",
      micUnavailable: "le micro n'est pas disponible — vous pouvez écrire",
      videoUnsupported: "ce navigateur ne peut pas afficher l'image en direct",
      restarting: "redémarrage du navigateur…",
      restartFailed: "rechargez la page pour continuer",
      micQueued: "en attente de la fin de ce tour",
      micSent: "envoyé, transcription…",
      micHearing: "j'écoute…",
      introBadge: "Démo en direct",
      introTitle: "Parlez à l'agent EspoCRM",
      introText:
        "Il pilote le vrai EspoCRM : ouvre des sections, trouve des enregistrements, remplit des formulaires et répond d'après l'écran.",
      language: "Langue",
      start: "Démarrer",
      introFine: "C'est une démo : rien de ce que vous dites n'est conservé. Votre voix est transcrite uniquement pour vous répondre.",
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
    notice: {
      notRunning: 'la demo no está en marcha — pulsa «Empezar»',
      anotherVisitor: 'otro visitante está controlando este navegador',
      agentOff: 'el agente está apagado ahora mismo — nadie puede responder',
      stillWorking: 'sigo trabajando en la línea anterior',
      voiceBudget: 'el presupuesto de hoy de la demo se ha agotado — gracias por probarla',
      tooManyTurns: 'demasiadas líneas en un minuto — espera un momento',
      speechOff: 'la voz está apagada ahora mismo; las respuestas están en el chat',
      speechFailed: 'no se pudo decir la respuesta; está en el chat',
      sttOff: 'el reconocimiento de voz está apagado — escribe la línea',
      sttBudget: 'el reconocimiento de voz de esta demo se ha agotado — escribe la línea',
      sttBusy: 'aún estoy transcribiendo la línea anterior; repítela en un momento',
      recordingTooLong: 'la grabación es demasiado larga; que dure menos de un minuto',
      heardNothing: 'no he oído nada en esa línea — inténtalo otra vez',
      sttFailed: 'no se pudo transcribir esa línea — inténtalo otra vez',
      turnFailed: 'la respuesta falló; repite la línea',
    },
    ui: {
      live: "en vivo",
      connecting: "conectando…",
      reconnecting: "reconectando",
      waiting: "esperando al navegador",
      disconnected: "desconectado — reconectando",
      busyTitle: "Todas las demos están ocupadas",
      busyText: "Las cinco demos están en marcha. Esta página tomará sola el siguiente hueco libre.",
      retry: "Reintentar",
      ready: "listo cuando quieras",
      finished: "demo terminada",
      paused: "en pausa",
      speaking: "hablando",
      hearing: "te escucho…",
      working: "trabajando en ello…",
      listening: "escuchando",
      transcribing: "transcribiendo…",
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
      pausedHint: "en pausa — pulsa Resume para continuar",
      micListening: "Escuchando — Pausa lo detiene",
      micPaused: "En pausa — pulsa Reanudar para escuchar",
      micNone: "sin micrófono — escribe en su lugar",
      micUnavailable: "el micrófono no está disponible — puedes escribir",
      videoUnsupported: "este navegador no puede mostrar la imagen en vivo",
      restarting: "reiniciando el navegador…",
      restartFailed: "recarga la página para continuar",
      micQueued: "en cola hasta que termine este turno",
      micSent: "enviado, transcribiendo…",
      micHearing: "escuchando…",
      introBadge: "Demo en vivo",
      introTitle: "Habla con el agente de EspoCRM",
      introText:
        "Controla el EspoCRM real: abre secciones, busca registros, rellena formularios y responde desde la pantalla.",
      language: "Idioma",
      start: "Empezar",
      introFine: "Es una demo: no se guarda nada de lo que dices. Tu voz se transcribe solo para responderte.",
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
    notice: {
      notRunning: 'la demo non è avviata — premi «Avvia»',
      anotherVisitor: 'un altro visitatore sta usando questo browser',
      agentOff: "l'agente è spento in questo momento — nessuno può rispondere",
      stillWorking: 'sto ancora lavorando alla riga precedente',
      voiceBudget: 'il budget di oggi della demo è esaurito — grazie per averla provata',
      tooManyTurns: 'troppe righe in un minuto — aspetta un momento',
      speechOff: 'la voce è spenta in questo momento; le risposte sono in chat',
      speechFailed: 'non è stato possibile dire la risposta; è in chat',
      sttOff: 'il riconoscimento vocale è spento — scrivi la riga',
      sttBudget: 'il riconoscimento vocale di questa demo è esaurito — scrivi la riga',
      sttBusy: 'sto ancora trascrivendo la riga precedente; ripetila tra un attimo',
      recordingTooLong: 'la registrazione è troppo lunga; resta sotto il minuto',
      heardNothing: 'non ho sentito nulla in quella riga — riprova',
      sttFailed: 'non è stato possibile trascrivere quella riga — riprova',
      turnFailed: 'la risposta è fallita; ripeti la riga',
    },
    ui: {
      live: "in diretta",
      connecting: "connessione…",
      reconnecting: "riconnessione",
      waiting: "attendo il browser",
      disconnected: "disconnesso — riconnessione",
      busyTitle: "Tutte le demo sono occupate",
      busyText: "Tutte e cinque le demo sono in corso. Questa pagina prenderà da sola il prossimo posto libero.",
      retry: "Riprova",
      ready: "pronto quando vuoi",
      finished: "demo terminata",
      paused: "in pausa",
      speaking: "sta parlando",
      hearing: "ti ascolto…",
      working: "ci sto lavorando…",
      listening: "in ascolto",
      transcribing: "trascrivo…",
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
      pausedHint: "in pausa — premi Resume per continuare",
      micListening: "In ascolto — Pausa lo ferma",
      micPaused: "In pausa — premi Riprendi per ascoltare",
      micNone: "nessun microfono — scrivi invece",
      micUnavailable: "il microfono non è disponibile — puoi scrivere",
      videoUnsupported: "questo browser non può mostrare l'immagine dal vivo",
      restarting: "riavvio del browser…",
      restartFailed: "ricarica la pagina per continuare",
      micQueued: "in coda fino alla fine di questo turno",
      micSent: "inviato, trascrivo…",
      micHearing: "ascolto…",
      introBadge: "Demo live",
      introTitle: "Parla con l'agente EspoCRM",
      introText:
        "Guida il vero EspoCRM: apre sezioni, trova record, compila moduli e risponde dalla schermata.",
      language: "Lingua",
      start: "Inizia",
      introFine: "È una demo: nulla di ciò che dici viene salvato. La tua voce viene trascritta solo per risponderti.",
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
    notice: {
      notRunning: 'de demo loopt niet — klik op ‘Start’',
      anotherVisitor: 'een andere bezoeker bestuurt deze browser',
      agentOff: 'de agent staat uit — er kan niemand antwoorden',
      stillWorking: 'ik ben nog met de vorige regel bezig',
      voiceBudget: 'het dagbudget van de demo is op — bedankt voor het proberen',
      tooManyTurns: 'te veel regels in een minuut — wacht even',
      speechOff: 'de stem staat uit; de antwoorden staan in de chat',
      speechFailed: 'het antwoord kon niet worden uitgesproken; het staat in de chat',
      sttOff: 'spraakherkenning staat uit — typ de regel',
      sttBudget: 'de spraakherkenning van deze demo is op — typ de regel',
      sttBusy: 'ik ben de vorige regel nog aan het transcriberen; zeg het zo nog eens',
      recordingTooLong: 'de opname is te lang; houd het onder een minuut',
      heardNothing: 'ik hoorde niets in die regel — probeer het nog eens',
      sttFailed: 'die regel kon niet worden getranscribeerd — probeer het nog eens',
      turnFailed: 'het antwoord mislukte; zeg de regel nog eens',
    },
    ui: {
      live: "live",
      connecting: "verbinden…",
      reconnecting: "opnieuw verbinden",
      waiting: "wachten op browser",
      disconnected: "verbinding weg — opnieuw verbinden",
      busyTitle: "Alle demo's zijn bezet",
      busyText: "Alle vijf demo's zijn bezet. Deze pagina neemt vanzelf de eerstvolgende vrije plek.",
      retry: "Opnieuw proberen",
      ready: "klaar wanneer jij het bent",
      finished: "demo afgelopen",
      paused: "gepauzeerd",
      speaking: "spreekt",
      hearing: "ik luister…",
      working: "bezig…",
      listening: "luistert",
      transcribing: "transcriberen…",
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
      pausedHint: "gepauzeerd — druk op Resume om door te gaan",
      micListening: "Luistert — Pauze stopt het",
      micPaused: "Gepauzeerd — druk op Hervatten om te luisteren",
      micNone: "geen microfoon — typ in plaats daarvan",
      micUnavailable: "de microfoon is niet beschikbaar — je kunt typen",
      videoUnsupported: "deze browser kan het livebeeld niet tonen",
      restarting: "browser wordt herstart…",
      restartFailed: "herlaad de pagina om verder te gaan",
      micQueued: "in de wachtrij tot deze beurt klaar is",
      micSent: "verzonden, transcriberen…",
      micHearing: "luisteren…",
      introBadge: "Live demo",
      introTitle: "Praat met de EspoCRM-agent",
      introText:
        "Hij bestuurt het echte EspoCRM: opent secties, vindt records, vult formulieren in en antwoordt vanaf het scherm.",
      language: "Taal",
      start: "Start",
      introFine: "Dit is een demo: niets van wat je zegt wordt opgeslagen. Je stem wordt alleen getranscribeerd om je te antwoorden.",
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
    notice: {
      notRunning: 'demo nie jest uruchomione — kliknij „Start”',
      anotherVisitor: 'inny gość steruje teraz tą przeglądarką',
      agentOff: 'agent jest teraz wyłączony — nikt nie odpowie',
      stillWorking: 'wciąż pracuję nad poprzednim zdaniem',
      voiceBudget: 'dzienny limit demo został wyczerpany — dziękujemy za próbę',
      tooManyTurns: 'za dużo zdań w ciągu minuty — chwilkę proszę',
      speechOff: 'mowa jest teraz wyłączona; odpowiedzi są w czacie',
      speechFailed: 'nie udało się wypowiedzieć odpowiedzi; jest w czacie',
      sttOff: 'rozpoznawanie mowy jest wyłączone — wpisz zdanie',
      sttBudget: 'limit rozpoznawania mowy w tym demo się skończył — wpisz zdanie',
      sttBusy: 'wciąż przepisuję poprzednie zdanie — powtórz za chwilę',
      recordingTooLong: 'nagranie jest za długie; zmieść się w minucie',
      heardNothing: 'nic nie usłyszałem w tym zdaniu — spróbuj jeszcze raz',
      sttFailed: 'nie udało się przepisać tego zdania — spróbuj jeszcze raz',
      turnFailed: 'odpowiedź się nie udała; powtórz zdanie',
    },
    ui: {
      live: "na żywo",
      connecting: "łączenie…",
      reconnecting: "ponowne łączenie",
      waiting: "czekam na przeglądarkę",
      disconnected: "rozłączono — ponowne łączenie",
      busyTitle: "Wszystkie dema są zajęte",
      busyText: "Wszystkie pięć dem jest w użyciu. Ta strona sama zajmie następne wolne miejsce.",
      retry: "Spróbuj ponownie",
      ready: "gotowe, gdy chcesz",
      finished: "demo zakończone",
      paused: "wstrzymane",
      speaking: "mówi",
      hearing: "słucham…",
      working: "pracuję nad tym…",
      listening: "słucha",
      transcribing: "transkrybuję…",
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
      pausedHint: "wstrzymane — naciśnij Resume, aby kontynuować",
      micListening: "Słucha — Pauza to zatrzyma",
      micPaused: "Wstrzymane — naciśnij Wznów, aby słuchać",
      micNone: "brak mikrofonu — pisz zamiast tego",
      micUnavailable: "mikrofon jest niedostępny — możesz pisać",
      videoUnsupported: "ta przeglądarka nie pokaże obrazu na żywo",
      restarting: "restartuję przeglądarkę…",
      restartFailed: "odśwież stronę, aby kontynuować",
      micQueued: "w kolejce do końca tej tury",
      micSent: "wysłano, transkrybuję…",
      micHearing: "słucham…",
      introBadge: "Demo na żywo",
      introTitle: "Porozmawiaj z agentem EspoCRM",
      introText:
        "Steruje prawdziwym EspoCRM: otwiera sekcje, znajduje rekordy, wypełnia formularze i odpowiada na podstawie ekranu.",
      language: "Język",
      start: "Start",
      introFine: "To demo: nic z tego, co mówisz, nie jest zapisywane. Głos jest transkrybowany tylko po to, by ci odpowiedzieć.",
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
    notice: {
      notRunning: 'демо не запущено — нажмите «Начать»',
      anotherVisitor: 'этим браузером сейчас управляет другой гость',
      agentOff: 'агент сейчас выключен — ответить некому',
      stillWorking: 'ещё работаю над прошлой фразой',
      voiceBudget: 'дневной лимит демо исчерпан — спасибо, что попробовали',
      tooManyTurns: 'слишком много фраз за минуту — подождите немного',
      speechOff: 'озвучка сейчас выключена; ответы — в чате',
      speechFailed: 'не удалось озвучить ответ; он есть в чате',
      sttOff: 'распознавание речи сейчас выключено — напишите фразу в чат',
      sttBudget: 'лимит распознавания в этой демонстрации исчерпан — напишите фразу в чат',
      sttBusy: 'ещё расшифровываю прошлую фразу — повторите через мгновение',
      recordingTooLong: 'запись слишком длинная; уложитесь в минуту',
      heardNothing: 'в этой фразе ничего не расслышал — попробуйте ещё раз',
      sttFailed: 'не удалось расшифровать фразу — попробуйте ещё раз',
      turnFailed: 'ответ не получился; повторите фразу',
    },
    ui: {
      live: "в эфире",
      connecting: "подключение…",
      reconnecting: "переподключение",
      waiting: "жду браузер",
      disconnected: "нет связи — переподключаюсь",
      busyTitle: "Все демо заняты",
      busyText: "Все пять демо сейчас идут. Эта страница сама займёт следующее освободившееся место.",
      retry: "Попробовать снова",
      ready: "готов, когда вы готовы",
      finished: "демо завершено",
      paused: "пауза",
      speaking: "говорю",
      hearing: "слушаю вас…",
      working: "работаю…",
      listening: "слушаю",
      transcribing: "распознаю…",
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
      pausedHint: "пауза — нажмите Resume, чтобы продолжить",
      micListening: "Слушаю — пауза остановит",
      micPaused: "Пауза — нажмите «Продолжить», чтобы слушать",
      micNone: "нет микрофона — печатайте",
      micUnavailable: "микрофон недоступен — можно печатать",
      videoUnsupported: "этот браузер не может показать живое изображение",
      restarting: "перезапускаю браузер…",
      restartFailed: "перезагрузите страницу, чтобы продолжить",
      micQueued: "в очереди до конца этого хода",
      micSent: "отправлено, расшифровываю…",
      micHearing: "слушаю…",
      introBadge: "Демо вживую",
      introTitle: "Поговорите с агентом EspoCRM",
      introText:
        "Он управляет настоящим EspoCRM: открывает разделы, находит записи, заполняет формы и отвечает по экрану.",
      language: "Язык",
      start: "Начать",
      introFine: "Это демо: мы ничего не сохраняем. Голос расшифровывает речевая модель — только чтобы ответить вам.",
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
