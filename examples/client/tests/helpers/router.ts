import { RouterContextProvider, type ActionFunctionArgs } from 'react-router';

export function routeArgs(request: Request): ActionFunctionArgs {
  const url = new URL(request.url);
  return { request, url, pattern: url.pathname, params: {}, context: new RouterContextProvider() };
}

export function formData(values: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(values)) form.set(name, value);
  return form;
}
