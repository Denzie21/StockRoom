import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { fromBuffer, type Entry, type ZipFile } from "yauzl";
import { SaxesParser } from "saxes";

export type WorkbookCell = string | number | null;
export type WorkbookSource = { sourceSha256: string; sheetName: string; headers: string[]; rowCount: number; rows: {rowNumber:number; cells:Record<string,WorkbookCell>; numericText:Record<string,string>}[] };
export type WorkbookOptions = { sheetName: string; headers: readonly string[]; expectedSourceSha256?: string };
const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const MAX_INPUT=10_000_000, MAX_TOTAL=64_000_000, MAX_ENTRY=20_000_000, MAX_ENTRIES=256, MAX_ROWS=20_000, MAX_COLS=128, MAX_CELLS=500_000;
const bad = (message: string): never => { throw new Error(`Invalid import workbook: ${message}`); };

// Read archive entries sequentially; never extract to disk or resolve URLs.
async function unzip(bytes: Buffer): Promise<Map<string,Buffer>> {
  const zip = await new Promise<ZipFile>((resolve,reject)=>fromBuffer(bytes,{lazyEntries:true,autoClose:false,validateEntrySizes:true,strictFileNames:true},(error,file)=>error?reject(error):resolve(file)));
  const parts=new Map<string,Buffer>(), seen=new Set<string>();
  let total=0, count=0;
  try {
    return await new Promise<Map<string,Buffer>>((resolve,reject)=>{
      zip.on("error",reject);
      zip.on("end",()=>resolve(parts));
      zip.on("entry",(entry:Entry)=>{
        void (async()=>{
          const name=entry.fileName;
          if (++count>MAX_ENTRIES || name.length>240 || !/^[A-Za-z0-9_./\[\]-]+$/.test(name) || name.startsWith("/") || name.split("/").some((p,i,a)=>p===".."||p==="."||(!p&&i!==a.length-1))) bad("Unsupported archive path or entry count");
          if(seen.has(name.toLowerCase())) bad("Duplicate archive entry");
          seen.add(name.toLowerCase());
          if(!Number.isSafeInteger(entry.uncompressedSize)||entry.uncompressedSize<0||entry.uncompressedSize>MAX_ENTRY||(total+=entry.uncompressedSize)>MAX_TOTAL) bad("Archive expansion limit exceeded");
          if((entry.generalPurposeBitFlag&1)!==0 || ![0,8].includes(entry.compressionMethod)) bad("Encrypted or unsupported archive entry");
          if(/(?:^|\/)(?:externalLinks|embeddings|activeX|vbaProject[^/]*|connections\.xml)(?:\/|$)/i.test(name)) bad("Active or external workbook content");
          if(name.endsWith("/")) {if(entry.uncompressedSize!==0) bad("Invalid directory entry"); zip.readEntry();return;}
          const stream=await new Promise<import("node:stream").Readable>((resolve,reject)=>zip.openReadStream(entry,(err,rs)=>err?reject(err):resolve(rs)));
          const chunks:Buffer[]=[];let length=0;
          try {for await(const chunk of stream){const b=Buffer.from(chunk);length+=b.length;if(length>entry.uncompressedSize||length>MAX_ENTRY) bad("Archive stream exceeds declared limit");chunks.push(b);}}
          finally {stream.destroy();}
          const data=Buffer.concat(chunks,length);
          if(length!==entry.uncompressedSize || crc32(data)!==(entry.crc32>>>0)) bad("Archive entry integrity failed");
          parts.set(name,data);zip.readEntry();
        })().catch(reject);
      });
      zip.readEntry();
    });
  } finally {zip.close();}
}

type Element={name:string;uri:string;attrs:Map<string,string>;children:Element[];text:string};
function xml(data:Buffer):Element {
  const input=new TextDecoder("utf-8",{fatal:true}).decode(data);
  const parser=new SaxesParser({xmlns:true} as const);
  const stack:Element[]=[];let root:Element|undefined,nodes=0;
  parser.on("error",()=>bad("Malformed XML"));
  parser.on("doctype",()=>bad("DOCTYPE is not permitted"));
  parser.on("processinginstruction",()=>bad("XML processing instruction not permitted"));
  parser.on("opentag",tag=>{
    if(++nodes>1_000_000||stack.length>=32||Object.keys(tag.attributes).length>64) bad("XML structure exceeds limits");
    const node:Element={name:tag.local,uri:tag.uri,attrs:new Map(),children:[],text:""};
    for(const a of Object.values(tag.attributes)) node.attrs.set(`${a.uri}|${a.local}`,a.value);
    const parent=stack.at(-1);if(parent)parent.children.push(node);else {if(root)bad("Multiple XML roots");root=node;}
    stack.push(node);
  });
  const text=(value:string)=>{const node=stack.at(-1);if(node){node.text+=value;if(node.text.length>100_000)bad("XML text exceeds limit");}};
  parser.on("text",text);parser.on("cdata",text);parser.on("closetag",()=>{stack.pop();});
  parser.write(input).close();
  return root??bad("Missing XML root");
}
function attr(n:Element,k:string,uri=""){return n.attrs.get(`${uri}|${k}`);}
function children(n:Element,name:string,uri=NS){return n.children.filter(c=>c.uri===uri&&c.name===name);}
function only(n:Element,name:string,uri=NS):Element {const items=children(n,name,uri);return items.length===1?items[0]!:bad(`Expected one ${name} element`);}
function rootIs(n:Element,name:string,uri:string){if(n.name!==name||n.uri!==uri)bad(`Unexpected ${name} XML root`);}
function part(parts:Map<string,Buffer>,path:string){return xml(parts.get(path)??bad("Required workbook part missing"));}
function plain(n:Element){if(n.children.length)bad("Unsupported nested cell text");return n.text;}
function targetPath(target:string|undefined,base:string){if(!target||!/^[A-Za-z0-9_./-]+$/.test(target)||target.split("/").includes("..")||target.split("/").includes("."))return bad("Unsupported relationship target");return target.startsWith("/")?target.slice(1):base+target;}
function relationships(n:Element){rootIs(n,"Relationships",PKG);const byId=new Map<string,Element>();for(const r of n.children){if(r.uri!==PKG||r.name!=="Relationship"||attr(r,"TargetMode")&&attr(r,"TargetMode")!=="Internal")bad("External or invalid relationship");const id=attr(r,"Id");if(!id||byId.has(id))bad("Duplicate or missing relationship ID");byId.set(id!,r);}return byId;}
function rich(n:Element):string {
  let out="";const direct=children(n,"t");const runs=children(n,"r");
  if(direct.length===1&&n.children.length===1)return plain(direct[0]!);
  if(!runs.length||runs.length!==n.children.length)bad("Unsupported rich text structure");
  for(const r of runs){if(r.children.some(c=>c.uri!==NS||!["rPr","t"].includes(c.name)))bad("Unsupported rich text run");out+=plain(only(r,"t"));if(out.length>32767)bad("Cell text exceeds Excel limit");}return out;
}
function cell(n:Element,strings:string[]):WorkbookCell {
  const type=attr(n,"t")??"n";
  if(n.children.some(c=>c.uri!==NS||!["v","is"].includes(c.name)))bad("Formula or unsupported cell content");
  if(!["n","s","inlineStr"].includes(type))bad("Unsupported cell type");
  if(!n.children.length)return null;
  if(n.children.length!==1)bad("Ambiguous cell value");
  if(type==="inlineStr"){const v=rich(only(n,"is"));if(v.length>32767)bad("Cell text exceeds Excel limit");return v;}
  const raw=plain(only(n,"v"));
  if(type==="s"){if(!/^\d{1,8}$/.test(raw)||Number(raw)>=strings.length)bad("Invalid shared string index");return strings[Number(raw)]!;}
  if(raw==="")return null;
  if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(raw)||raw.length>100)bad("Invalid numeric cell");
  const v=Number(raw);if(!Number.isFinite(v)||Math.abs(v)>Number.MAX_SAFE_INTEGER||(v===0&&/[1-9]/.test(raw.split(/[Ee]/)[0]!)))bad("Unsafe numeric cell");
  // Excel stores numbers as doubles. Preserve their numeric type, never infer an identifier or display format.
  return v;
}
function coord(ref:string|undefined){const m=/^([A-Z]{1,3})([1-9]\d{0,5})$/.exec(ref??"");if(!m)return bad("Invalid cell coordinate");let col=0;for(const c of m[1]!)col=col*26+c.charCodeAt(0)-64;return {col,row:Number(m[2])};}
export async function readClientImportWorkbook(data:Uint8Array,options:WorkbookOptions):Promise<WorkbookSource>{
  if(!(data instanceof Uint8Array)||data.length===0||data.length>MAX_INPUT)bad("Workbook byte limit exceeded");
  if(!options||typeof options.sheetName!=="string"||!options.sheetName.trim()||options.sheetName.length>31||!Array.isArray(options.headers)||!options.headers.length||options.headers.length>MAX_COLS||options.headers.some(h=>typeof h!=="string"||!h.trim()||h.length>200)||new Set(options.headers).size!==options.headers.length)bad("Invalid worksheet schema");
  const headers=[...options.headers],sheetName=options.sheetName,expected=options.expectedSourceSha256;
  const bytes=Buffer.from(data), sourceSha256=createHash("sha256").update(bytes).digest("hex");
  if(expected!==undefined&&(!/^[a-f0-9]{64}$/.test(expected)||expected!==sourceSha256))bad("Source fingerprint mismatch");
  const parts=await unzip(bytes);
  const types=part(parts,"[Content_Types].xml");rootIs(types,"Types",CT);
  if(types.children.some(n=>/macroEnabled|vbaProject|externalLink|oleObject|activeX/i.test(attr(n,"ContentType")??"")))bad("Active workbook content");
  // Every relationship file is inspected; no external resource is followed.
  for(const [name,buffer] of parts)if(name.endsWith(".rels"))relationships(xml(buffer));
  const top=relationships(part(parts,"_rels/.rels"));
  const office=[...top.values()].filter(r=>attr(r,"Type")===`${REL}/officeDocument`);
  if(office.length!==1||targetPath(attr(office[0]!,"Target"),"")!=="xl/workbook.xml")bad("Unsupported workbook root relationship");
  const workbook=part(parts,"xl/workbook.xml");rootIs(workbook,"workbook",NS);
  if(workbook.children.some(c=>c.name==="externalReferences"||c.name==="definedNames"&&c.children.length>0))bad("Unsupported workbook references");
  const sheets=children(only(workbook,"sheets"),"sheet");
  // Single-sheet import format, deliberately fail closed on additional sheets.
  if(sheets.length!==1||attr(sheets[0]!,"name")!==sheetName||!([undefined,"visible"].includes(attr(sheets[0]!,"state"))))bad("Expected one visible configured worksheet");
  const rels=relationships(part(parts,"xl/_rels/workbook.xml.rels"));
  const sheetRel=rels.get(attr(sheets[0]!,"id",REL)??"");
  if(!sheetRel||attr(sheetRel,"Type")!==`${REL}/worksheet`)bad("Invalid worksheet relationship");
  const sheetPath=targetPath(attr(sheetRel!,"Target"),"xl/");
  if(!/^xl\/worksheets\/[A-Za-z0-9_.-]+\.xml$/.test(sheetPath))bad("Unsupported worksheet location");
  const stringRels=[...rels.values()].filter(r=>attr(r,"Type")===`${REL}/sharedStrings`);
  if(stringRels.length>1)bad("Ambiguous shared strings");
  let strings:string[]=[];
  if(stringRels.length){const table=part(parts,targetPath(attr(stringRels[0]!,"Target"),"xl/"));rootIs(table,"sst",NS);strings=children(table,"si").map(rich);if(strings.length>MAX_CELLS||strings.some(s=>s.length>32767))bad("Shared string limit exceeded");}
  const sheet=part(parts,sheetPath);rootIs(sheet,"worksheet",NS);
  const declaredType=(path:string,type:string)=>types.children.filter(n=>n.uri===CT&&n.name==="Override"&&attr(n,"PartName")===`/${path}`&&attr(n,"ContentType")===type).length===1;
  if(!declaredType("xl/workbook.xml","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml")||!declaredType(sheetPath,"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"))bad("Invalid workbook content type");
  if(sheet.children.some(c=>c.uri!==NS||["mergeCells","hyperlinks","drawing","legacyDrawing","oleObjects","controls","extLst"].includes(c.name)))bad("Unsupported worksheet feature");
  const sheetData=only(sheet,"sheetData");
  const rawRows=children(sheetData,"row");
  if(rawRows.length!==sheetData.children.length)bad("Unexpected worksheet row structure");
  const rows=new Map<number,Map<number,WorkbookCell>>(), numericRows=new Map<number,Map<number,string>>();let last=0,cells=0;
  for(const row of rawRows){const raw=attr(row,"r")??"";if(!/^[1-9]\d{0,5}$/.test(raw))bad("Invalid row number");const number=Number(raw);if(number<=last||number>MAX_ROWS+1)bad("Invalid or excessive row range");last=number;
    const values=new Map<number,WorkbookCell>(), numeric=new Map<number,string>();let prior=0;
    for(const n of row.children){if(n.uri!==NS||n.name!=="c"||++cells>MAX_CELLS)bad("Unexpected row content or cell limit exceeded");const pos=coord(attr(n,"r"));if(pos.row!==number||pos.col<=prior||pos.col>16384)bad("Invalid or duplicate cell coordinate");prior=pos.col;const value=cell(n,strings);if(pos.col>headers.length&&value!==null)bad("Unexpected populated column");if(pos.col<=headers.length){values.set(pos.col,value);if(typeof value==="number")numeric.set(pos.col,plain(only(n,"v")));}}
    rows.set(number,values);numericRows.set(number,numeric);
  }
  const header=rows.get(1);if(!header||headers.some((h,i)=>header.get(i+1)!==h))bad("Unexpected header schema");
  if(last<1||(last-1)*headers.length>MAX_CELLS)bad("Workbook cell budget exceeded");
  const result:WorkbookSource={sourceSha256,sheetName,headers,rowCount:last-1,rows:[]};
  for(let number=2;number<=last;number++){const values=rows.get(number);result.rows.push({rowNumber:number,cells:Object.fromEntries(headers.map((h,i)=>[h,values?.get(i+1)??null])),numericText:Object.fromEntries([...(numericRows.get(number)??[])].map(([col,raw])=>[headers[col-1]!,raw]))});}
  return result;
}
