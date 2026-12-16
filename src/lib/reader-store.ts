import {get,put,BlobPreconditionFailedError} from '@vercel/blob';
import {readOrderVersioned} from './orders.ts';
import {normalizeEtagForIfMatch} from './blob-etag.ts';
import {parseBlobToken} from './checkout-blob-identity.ts';
import {getBlobNamespace} from './blob-namespace.ts';
import {Refusal,type Store} from './reader-core.ts';

export function runtimeStore():Store|null{
 const env=process.env,token=env.HSB_READER_PRIVATE_TOKEN;
 if(env.VERCEL_ENV!=='production'||env.HSB_READER_ENABLED!=='true'||!token||!env.BLOB_READ_WRITE_TOKEN||getBlobNamespace()!=='')return null;
 const anchor=Date.parse(env.HSB_READER_ANCHOR_UTC||'');
 if(!Number.isSafeInteger(anchor)||anchor<=0||anchor>Date.now()||new Date(anchor).toISOString()!==env.HSB_READER_ANCHOR_UTC)return null;
 const storeId=parseBlobToken(token,'feedback').storeId;
 if(storeId!==env.HSB_READER_STORE_ID||Object.entries(env).some(([k,v])=>k!=='HSB_READER_PRIVATE_TOKEN'&&v?.trim().startsWith('vercel_blob_rw_')&&parseBlobToken(v,k).storeId===storeId))return null;
 const path='feedback/v1/ledger.json';
 return {
   order:id=>readOrderVersioned(id),
   async read(){
     const result=await get(path,{access:'private',token,useCache:false});
     if(!result)return {etag:null,data:{schema:1,anchor,entries:[],unsubscribed:[]}};
     if(result.statusCode!==200||!result.stream)throw new Refusal(503);
     const etag=normalizeEtagForIfMatch(result.blob.etag);
     const data=await new Response(result.stream).json();
     if(!etag||data.anchor!==anchor)throw new Refusal(503);
     return {etag,data};
   },
   async write(data,etag){
     try{await put(path,JSON.stringify(data),{token,access:'private',addRandomSuffix:false,cacheControlMaxAge:0,contentType:'application/json',allowOverwrite:!!etag,...(etag?{ifMatch:etag}:{})})}
     catch(err){if(err instanceof BlobPreconditionFailedError)throw new Refusal(409);throw err}
   }
 };
}
