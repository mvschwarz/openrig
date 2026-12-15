import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { readHostHeaders } from '../src/domain/hosts/host-headers.js';
import { remoteJsonRequest, remoteRawRequest } from '../src/domain/hosts/remote-daemon-http.js';
import { remoteTerminalReach } from '../src/domain/hosts/remote-terminal.js';
import type { HttpHostEntry } from '../src/domain/hosts/hosts-registry-reader.js';

const VALUE='local-header-canary-41';
let url:string;
const server=createServer((_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end('{"ok":true}');});
beforeAll(async()=>{await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const a=server.address();if(!a||typeof a==='string')throw new Error('listener');url=`http://127.0.0.1:${a.port}`;});
afterAll(async()=>{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));});
const host=():HttpHostEntry=>({id:'header-fixture',transport:'http',url,headers_file:'/fixture/headers'});

describe('header input and diagnostic boundaries',()=>{
  it.each(['X_Test','X.Test','__proto__'])('a name the HTTP implementation accepts is retained: %s',async name=>{
    expect(()=>validateHeaderName(name)).not.toThrow();
    const native=new Headers();native.set(name,VALUE);
    expect((await fetch(url,{headers:native})).status).toBe(200);
    const result=readHostHeaders(host(),()=>`${name}: ${VALUE}`);
    expect(result.ok).toBe(true);
    if(result.ok){expect(Object.hasOwn(result.headers,name)).toBe(true);expect(result.headers[name]).toBe(VALUE);}
  });

  it.each([0,1,256])('a value the HTTP implementation rejects is a file error, with no value in the diagnostic: %i',code=>{
    const value=VALUE+String.fromCharCode(code)+'tail';
    expect(()=>validateHeaderValue('X-Test',value)).toThrow();
    const result=readHostHeaders(host(),()=>`X-Test: ${value}`);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(VALUE);
  });

  it.each(['json','raw'] as const)('native %s rejection never returns the configured value and stops before fetch',async mode=>{
    let calls=0;
    const fetchImpl:typeof fetch=(...args)=>{calls++;return fetch(...args);};
    const opts={timeoutMs:1000,readFile:()=>`X-Test: ${VALUE}${String.fromCharCode(0)}tail`,fetchImpl};
    const result=mode==='json'?await remoteJsonRequest(host(),'/check',{...opts,method:'GET'}):await remoteRawRequest(host(),'/check',opts);
    expect(JSON.stringify(result)).not.toContain(VALUE);
    expect(result).toMatchObject({ok:false,kind:'bearer'});
    expect(calls).toBe(0);
  });

  it('a legal interior tab is treated consistently by HTTP and the terminal preflight',async()=>{
    const value=VALUE+String.fromCharCode(9)+'tail';
    expect(()=>validateHeaderValue('X-Test',value)).not.toThrow();
    const native=new Headers();native.set('X-Test',value);
    expect((await fetch(url,{headers:native})).status).toBe(200);
    const result=await remoteTerminalReach('header-fixture','worker@fixture',{loadRegistry:()=>({ok:true,registry:{hosts:[host()],pullReceivers:[]}}),readFile:()=>`X-Test: ${value}`});
    expect(result.ok).toBe(true);
  });
});
