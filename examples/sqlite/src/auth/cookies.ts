import { SESSION_TTL } from '../config.js';

const REFRESH_COOKIE = 'session_tether';
const ACCESS_COOKIE = 'session_tether_access';
const REMEMBER_COOKIE = 'session_tether_remember';

function readCookie(request: Request, name: string): string | undefined {
  return request.headers.get('cookie')?.split(';').map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith(`${name}=`))?.slice(name.length + 1);
}

export const cookieToken = (request: Request) => readCookie(request, REFRESH_COOKIE);
export const accessCookie = (request: Request) => readCookie(request, ACCESS_COOKIE);

export class SessionCookies {
  private readonly secure: string;

  constructor(clientOrigin: string) {
    this.secure = clientOrigin.startsWith('https:') ? '; Secure' : '';
  }

  private write(headers: Headers, name: string, token: string, maxAge?: number): void {
    const persistence = maxAge === undefined ? '' : `; Max-Age=${maxAge}`;
    headers.append('Set-Cookie', `${name}=${token}; Path=/; HttpOnly; SameSite=Lax${this.secure}${persistence}`);
  }

  set(headers: Headers, token: string, remember: boolean): void {
    this.write(headers, REFRESH_COOKIE, token, remember ? SESSION_TTL / 1000 : undefined);
    this.write(headers, REMEMBER_COOKIE, remember ? '1' : '', remember ? SESSION_TTL / 1000 : 0);
  }

  isRemembered(request: Request): boolean {
    return readCookie(request, REMEMBER_COOKIE) === '1';
  }

  setAccess(headers: Headers, token: string): void {
    // The JWT's expiry determines when the access token stops working.
    // The refresh cookie determines whether sign-in survives a browser restart.
    this.write(headers, ACCESS_COOKIE, token);
  }

  clear(headers: Headers): void {
    this.write(headers, REFRESH_COOKIE, '', 0);
    this.write(headers, ACCESS_COOKIE, '', 0);
    this.write(headers, REMEMBER_COOKIE, '', 0);
  }
}
