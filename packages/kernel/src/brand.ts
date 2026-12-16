declare const brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type ParseError = { readonly code: "invalid-format"; readonly input: string; readonly expected: string };
