import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { UserRole } from '../constants/roles';

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = (process.env.JWT_EXPIRES_IN || '1h') as jwt.SignOptions['expiresIn'];

export interface ITokenPayload {
  sid?: string;
  id: string;
  username: string;
  email: string;
  role?: UserRole;
  isAdmin?: boolean;
}

export const generateToken = (payload: ITokenPayload): string => {
  if (!JWT_SECRET) throw Error("JWT_SECRET required");
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
};

export const verifyToken = (token: string): ITokenPayload | null => {
  try {
    if (!JWT_SECRET || typeof token !== 'string') return null;
    const claims = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof claims === 'string' || !claims.exp || typeof claims.id !== 'string') return null;
    return claims as ITokenPayload;
  } catch (error) {
    return null;
  }
};
