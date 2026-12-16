import {handle} from '@/lib/reader-http';
import {runtimeStore} from '@/lib/reader-store';
export const dynamic='force-dynamic';
export function GET(r:Request){return handle(r,false,runtimeStore)}
export function POST(r:Request){return handle(r,false,runtimeStore)}
