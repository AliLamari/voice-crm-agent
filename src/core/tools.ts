/**
 * The tools the model may call. Saving is in the list, but the server checks
 * the confirmation gate before it runs — the promise in the prompt is not what
 * stops an unconfirmed save.
 */
export const TOOL_SCHEMA = [
  {
    type: "function",
    function: {
      name: "inaudible",
      description:
        "Use when the line you were given is not an instruction or a question about this CRM: gibberish, a fragment of a word, a stray sound, words nobody here speaks. It says in the log that nothing intelligible was heard; then ask them in one short sentence to say it again. Never act on such a line, never guess what it meant, and never repeat its words.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "navigate",
      description:
        "Open any section of the app by its name (Home, Contacts, Accounts, Calendar…). Use it when the user asks to go somewhere.",
      parameters: {
        type: "object",
        properties: {
          section: { type: "string", description: "Section name, as the user said it or as it appears in the app." },
        },
        required: ["section"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "readPage",
      description:
        "Read the page on screen as data: kind, columns, rows, total, and every field (ids f1, f2…) and action (ids a1, a2…) with its label, type and value, plus messages in the app's own words. Call it before answering about the page and before acting on it.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "type",
      description:
        "Write a value into the field with this id from the last readPage: text, number, a checkbox, an option's name for a select, or an existing record's name for a lookup. Use only ids from that read; a stale refusal means the screen changed, so read it again.",
      parameters: {
        type: "object",
        properties: {
          fieldId: { type: "string", description: "Field id from readPage, e.g. f2." },
          value: { type: "string", description: "Exact value as the user said it, never invented." },
        },
        required: ["fieldId", "value"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "click",
      description:
        "Press the button or link with this id from the last readPage — including a row (r1) to open its record, and a dialog button. Pressing a Save button saves as well; the confirmation rule still decides whether this draft may be saved.",
      parameters: {
        type: "object",
        properties: {
          actionId: { type: "string", description: "Action id from readPage, e.g. a3." },
        },
        required: ["actionId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "submit",
      description:
        "Press the save button with this id and report what the app answered. Refused unless the user has confirmed this exact draft.",
      parameters: {
        type: "object",
        properties: {
          actionId: { type: "string", description: "Save action id from readPage, e.g. a1." },
        },
        required: ["actionId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "lookupSection",
      description:
        "Look up what a section of the app is for, from the site map, or what a menu heading contains (\"what is in Activities?\"). Use it for questions about parts you are not looking at. It does not read the screen.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Section name or the words the user used." },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "searchList",
      description:
        "Search the list on screen by words and read what matches. Use it to find a record that is not among the visible rows. An empty query clears the filter.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to look for, as the user said them." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remove",
      description:
        "Remove the record that is open. Irreversible: refused unless the user has just confirmed deleting this exact record.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "confirmDuplicate",
      description:
        "Answer the app's duplicate prompt with its Create button. Only after the user agrees to create it anyway.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "highlight",
      description:
        "Point at something on screen without touching it: ring it for a few seconds. Use it when the visitor asks where something is, asks to see it, or when the answer is about an area of the page, then say it in one sentence. Showing never presses: do not click, open or search in place of it, and after searchList ring the row it found. The target is a handle from the last readPage (f1, a2, r3), an area word (list, form, record, toolbar, menu, search, folders, dashboard) or a section name from the menu.",
      parameters: {
        type: "object",
        properties: {
          target: {
            type: "string",
            description: "Handle from readPage (f2, r1), an area word (list, form, toolbar, menu), or a section name.",
          },
        },
        required: ["target"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "verify",
      description:
        "Reopen the record that was just saved and report which of the typed values it actually shows. Do this before saying a save is confirmed.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
] as const;

export const TOOL_NAMES = TOOL_SCHEMA.map((tool) => tool.function.name);

export type ToolName = (typeof TOOL_SCHEMA)[number]["function"]["name"];
