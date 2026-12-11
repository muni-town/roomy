/**
 * The Colibri lexicons this client calls, declared locally.
 *
 * `@atproto/api` only sends an XRPC method its lexicon set knows, so a caller
 * of a non-bsky method has to supply the definition. These are the Colibri
 * beta lexicons trimmed to what the settings page needs: the parameter and
 * input names the request serializer uses, and the method type (which decides
 * GET or POST). The server validates the payloads; the output schemas here are
 * deliberately permissive, because the views are read through typed interfaces
 * in `client.ts`.
 */

type Property = { type: string; format?: string; items?: Property };

interface MethodDefinition {
  type: "query" | "procedure";
  parameters?: {
    type: "params";
    required?: string[];
    properties: Record<string, Property>;
  };
  input?: {
    encoding: "application/json";
    schema: {
      type: "object";
      required?: string[];
      properties: Record<string, Property>;
    };
  };
  output?: {
    encoding: "application/json";
    schema: { type: "object" };
  };
}

interface LexiconDocument {
  lexicon: 1;
  id: string;
  defs: { main: MethodDefinition };
}

const did: Property = { type: "string", format: "did" };
const recordKey: Property = { type: "string", format: "record-key" };
const spaceRef: Property = { type: "string", format: "space-ref" };
const string: Property = { type: "string" };

const JSON_OUTPUT: MethodDefinition["output"] = {
  encoding: "application/json",
  schema: { type: "object" },
};

export const COLIBRI_LEXICONS: readonly LexiconDocument[] = [
  {
    lexicon: 1,
    id: "social.colibri.beta.actor.listCommunities",
    defs: {
      main: { type: "query", output: JSON_OUTPUT },
    },
  },
  {
    lexicon: 1,
    id: "social.colibri.beta.community.listCategories",
    defs: {
      main: {
        type: "query",
        parameters: {
          type: "params",
          required: ["community"],
          properties: { community: did },
        },
        output: JSON_OUTPUT,
      },
    },
  },
  {
    lexicon: 1,
    id: "social.colibri.beta.community.listChannels",
    defs: {
      main: {
        type: "query",
        parameters: {
          type: "params",
          required: ["community"],
          properties: { community: did },
        },
        output: JSON_OUTPUT,
      },
    },
  },
  {
    lexicon: 1,
    id: "social.colibri.beta.category.create",
    defs: {
      main: {
        type: "procedure",
        input: {
          encoding: "application/json",
          schema: {
            type: "object",
            required: ["community", "name"],
            properties: { community: did, name: string },
          },
        },
        output: JSON_OUTPUT,
      },
    },
  },
  {
    lexicon: 1,
    id: "social.colibri.beta.channel.create",
    defs: {
      main: {
        type: "procedure",
        input: {
          encoding: "application/json",
          schema: {
            type: "object",
            required: ["community", "name", "type"],
            properties: {
              community: did,
              category: recordKey,
              name: string,
              type: string,
              description: string,
            },
          },
        },
        output: JSON_OUTPUT,
      },
    },
  },
  {
    lexicon: 1,
    id: "social.colibri.beta.thread.create",
    defs: {
      main: {
        type: "procedure",
        input: {
          encoding: "application/json",
          schema: {
            type: "object",
            required: ["community", "channel", "name"],
            properties: { community: did, channel: spaceRef, name: string },
          },
        },
        output: JSON_OUTPUT,
      },
    },
  },
  {
    lexicon: 1,
    id: "social.colibri.beta.bridge.redeemPairing",
    defs: {
      main: {
        type: "procedure",
        input: {
          encoding: "application/json",
          schema: {
            type: "object",
            required: ["community", "code"],
            properties: { community: did, code: string },
          },
        },
        output: JSON_OUTPUT,
      },
    },
  },
  {
    lexicon: 1,
    id: "social.colibri.beta.bridge.update",
    defs: {
      main: {
        type: "procedure",
        input: {
          encoding: "application/json",
          schema: {
            type: "object",
            required: ["community", "registration"],
            properties: {
              community: did,
              registration: recordKey,
              channels: { type: "array", items: string },
              links: { type: "array", items: { type: "object" } },
              enabled: { type: "boolean" },
            },
          },
        },
        output: JSON_OUTPUT,
      },
    },
  },
  {
    lexicon: 1,
    id: "social.colibri.beta.bridge.listRegistrations",
    defs: {
      main: {
        type: "query",
        parameters: {
          type: "params",
          required: ["community"],
          properties: { community: did },
        },
        output: JSON_OUTPUT,
      },
    },
  },
];
