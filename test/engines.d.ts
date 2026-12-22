declare module 'ejs' {
  import type { ExpressViewEngine, ViewData } from '../src/http/views.js';

  const ejs: {
    __express: ExpressViewEngine;
    renderFile: ExpressViewEngine & ((
      path: string,
      data: ViewData,
      options: { delimiter?: string; views?: string | string[]; cache?: boolean },
      callback: (error: unknown, html?: string) => void,
    ) => unknown);
    clearCache(): void;
  };
  export default ejs;
}

declare module 'pug' {
  import type { ExpressViewEngine } from '../src/http/views.js';

  const pug: { __express: ExpressViewEngine };
  export default pug;
}

declare module 'hbs' {
  import type { ExpressViewEngine } from '../src/http/views.js';

  const hbs: { __express: ExpressViewEngine };
  export default hbs;
}
