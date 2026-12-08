// Sentry 11 collects user info, cookies, headers, query strings and bodies by
// default. Every Worker and browser SDK passes this one policy so none of them
// can drift back to the collect-all defaults. Keep this module dependency-free:
// the web and apex browser bundles import it.
const deniedHeaderParts = ["forwarded", "-ip", "remote-", "via", "-user"];

export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { deny: deniedHeaderParts },
    response: { deny: deniedHeaderParts },
  },
  urlQueryParams: false,
  httpBodies: [],
  databaseQueryData: false,
  queues: false,
  genAI: { inputs: false, outputs: false },
  graphQL: { document: false, variables: false },
};
