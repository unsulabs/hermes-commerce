export const MAX_GRAMS = 1_000_000_000n;

const identity = (name:string) => name.normalize("NFD").replace(/\p{M}/gu,"")
  .toLowerCase().replace(/\s+/g," ").trim();

// Imported homonyms carry a technical suffix. It never disambiguates a ticket.
const label=(s:string)=>identity(s).replace(/ · [a-f0-9]{6}$/,"");
const species=(s:string)=>s.match(/\b(pollo|cerdo|res)\b/)?.[0]??(s==="herradura"?"pollo":undefined);
const generic=/^(?:canal(?: de)? )?(pollo|cerdo|res)$/;
const independent=/\b(huesos?|higado|chorizo|preparad[oa]|marinad[oa]|adobad[oa]|molida|mixt[ao]|hamburguesa|alambre|ahumad[ao]|prensado|pastor|manteca|tocino|grasa|papas|arrachera)\b/;
const cut=(s:string)=>label(s).replace(/ (de )?(res|pollo|cerdo)$/,"");

// R03: only listed cuts inherit a channel. A family or a price alone is not a rule.
const channelCuts: Record<string,readonly string[]> = {
  res:["bistec","bistec de res","bola","pulpa","pulpa bola","tapa","diezmillo","peinecillo","peinesillo","sirloin","cocido especial","cocido surtido","molida especial","suadero","falda de res","filete de res","chambarete de res","costilla de res","costilla"],
  cerdo:["costilla","costilla de cerdo","pierna","pierna de cerdo","espalda","espaldilla","lomo","chamorro","chuleta cerdo","chuleta de cerdo","cabeza","manitas","lengua"],
  pollo:["pollo entero","herradura","bistec de pollo","pechuga de pollo","pechuga con hueso","pechuga sin hueso","ala","alitas"]
};
export function stockRule(product:string,family:string){
  const name=label(product),group=label(family);
  if(/^(?:arrachera|rachera)( de (cerdo|res))?$/.test(name))return "direct";
  if(name==="espinazo"&&group==="cerdo")return "shared";
  if(generic.test(name)||name==="papas"||name==="grasa")return "input";
  if(Object.hasOwn(channelCuts,group)&&channelCuts[group]!.includes(name))return "cut";
  if(["pierna","pechuga fria"].includes(name))return "separate";
  if(/\b(higado|hueso|huesos)\b/.test(name))return "separate";
  return independent.test(name)?"prepared":"review";
}

// A cashier may correct a channel for this line only, never a separate purchase.
export function saleChannels(sources:string[],stock:{source:string;name:string}[]){
  const groups=["res","cerdo","pollo"].map(key=>{
    const ids=new Set(stock.filter(l=>label(l.name).replace(/^canal (de )?/,"canal ")==="canal "+key).map(l=>l.source));
    return {key,name:"Canal de "+key,id:ids.size===1?[...ids][0]:undefined,current:sources.length===1&&ids.has(sources[0]!)};
  });
  return groups.some(g=>g.current)?groups:[];
}

// R03: an unqualified cut can be allocated manually on this line only.
// Never override an explicit species, an independent product or a known variant.
export function validSaleChannel(product:{name:string;family:string;sources:string[]},
  channel:ReturnType<typeof saleChannels>[number]|undefined,
  candidates:{active:boolean;sources:string[]}[]=[]){
  if(!channel?.id||product.sources.length!==1)return false;
  if(channel.current)return channel.id===product.sources[0]&&compatibleSource(product.name,product.family,channel.name);
  const name=label(product.name);
  return !species(name)&&name!=="molida especial"&&stockRule(name,product.family)==="cut"&&
    !candidates.some(c=>c.active&&c.sources.includes(channel.id!));
}

export type StockSource={id:string;name:string;held:boolean;documented:boolean};
export function resolveOrigin(product:string,family:string,links:string[],sources:StockSource[]){
  const linked=sources.find(s=>s.id===links[0]);
  if(links.length>1||links.length===1&&(!linked||!compatibleSource(product,family,linked.name)))return;
  const own=sources.filter(s=>ownSource(product,s.name));
  if(linked&&ownSource(product,linked.name))return linked;
  // Purchased or produced separately, even if exhausted: never spill to a canal.
  if(own.length>1)return;
  const separate=own[0];
  if(separate?.documented&&compatibleSource(product,family,separate.name))return separate;
  if(separate?.held)return;
  if(linked)return linked;
  if(stockRule(product,family)!=="cut")return;
  const channels=sources.filter(s=>/^canal (de )?(res|pollo|cerdo)$/.test(label(s.name))&&compatibleSource(product,family,s.name));
  return channels.length===1?channels[0]:undefined;
}

export function sameCut(item:string,product:string) {
  const a=label(item),b=label(product);
  if(a===b)return true;
  if(!a||!b||generic.test(a)||generic.test(b)||/\bmolida\b/.test(a+" "+b))return false;
  return cut(a)===cut(b)&&(!species(a)||!species(b)||species(a)===species(b));
}
export function ownSource(product:string,source:string){
  return label(product)===label(source);
}
// Compatibility is only a veto. resolveOrigin decides the effective source.
export function compatibleSource(item:string,family:string,source:string,product=item) {
  const name=label(item),target=label(product),group=identity(family),origin=label(source);
  if(!group||!origin||!target||!sameCut(name,target))return false;
  if(new Set([name,target,group,origin].map(species).filter(Boolean)).size>1)return false;
  if(cut(target)==="costilla"&&species(origin)==="pollo")return false;
  // Operator decision for this one cut only. An explicit binding is required.
  if(target==="espinazo")return group==="cerdo"&&origin==="cerdo";
  if(target==="molida especial"&&!ownSource(target,origin))return group==="res"&&/^canal (de )?res$/.test(origin);
  if(ownSource(target,origin))return true;
  if(/^carne de (res|pollo|cerdo)( compartida)?$/.test(origin)&&!independent.test(target))
    return species(group)===species(origin)&&!target.startsWith("canal ");
  if(stockRule(target,group)==="direct"||generic.test(target)||(independent.test(name+" "+target)&&stockRule(target,group)!=="cut"))return false;
  return /^canal (de )?(pollo|res|cerdo)$/.test(origin)&&
    species(origin)===(species(target)??species(group));
}

// Keep the variety intact when the ticket includes the optional word "carne".
const ticketLabel=(s:string)=>label(s).replace(/^[bv]iste[ck]\b/,"bistec").replace(/ *\/ */g,"/").replace(/^carne molida(?= |$)/,"molida");

// A bare cut can have more than one species even with just one active alias.
export function exactTicketIdentity(item:string,product:string,aliases:string[]){
  return !ambiguousCut(item)&&[product,...aliases].some(n=>ticketLabel(n)===ticketLabel(item));
}
export function ambiguousCut(item:string){
  return ["bistec","costilla","molida","carne molida","pechuga","chuleta","hueso","cocido"].includes(ticketLabel(item));
}
export function ticketChoice(item:string,product:string,aliases:string[]=[],family=""){
  if(new Set([item,product,family].map(label).map(species).filter(Boolean)).size>1)return false;
  const raw=ticketLabel(item),name=ticketLabel(product);
  if(cut(raw)==="costilla" && [product,family].some(v=>species(label(v))==="pollo"))return false;
  if(ambiguousCut(raw)){
    if(/^((carne )?molida)$/.test(raw))return /^(carne )?molida( |$)/.test(name);
    return cut(name)===raw||name.startsWith(raw+" ");
  }
  if(sameCut(raw,name))return true;
  if(generic.test(label(item))||generic.test(label(product))||ambiguousCut(item)||/\bmolida\b/.test(label(item)))return false;
  return aliases.some(a=>ticketLabel(a)===raw);
}
type TicketProduct={id:string;name:string;aliases:string[];family:string;price:number|null;active?:boolean};
// A previously unknown label may only become an alias by explicit review.
// Never reinterpret a species, an ambiguous cut or a known (even inactive) name.
export function canAuthorizeAlias(item:string,target:TicketProduct,products:TicketProduct[]){
  if(!item.trim()||target.active===false||ambiguousCut(item)||generic.test(label(item))||
     ambiguousCut(target.name)||generic.test(label(target.name))||/\bmolida\b/.test(label(item+" "+target.name)))return false;
  if(products.some(p=>exactTicketIdentity(item,p.name,p.aliases)||ticketChoice(item,p.name,p.aliases,p.family)))return false;
  return ticketChoice(item,target.name,[item],target.family);
}
// Explicit corrections only. Never feed these alternatives into automatic matching.
export function correctionChoices<T extends TicketProduct>(matched:T[],products:T[]){
  const cuts=new Set(matched.map(p=>cut(ticketLabel(p.name))).filter(n=>n&&!generic.test(n)));
  return products.filter(p=>p.active!==false && (matched.includes(p) ||
    (cuts.has(cut(ticketLabel(p.name))) && ticketChoice(cut(ticketLabel(p.name)),p.name,[],p.family))));
}
export function identifyTicket<T extends TicketProduct>(item:string,price:number|null|undefined,products:T[]){
  const candidates=products.filter(p=>p.active!==false&&ticketChoice(item,p.name,p.aliases,p.family));
  const first=candidates[0];
  const explicit=candidates.length===1&&first&&exactTicketIdentity(item,first.name,first.aliases);
  const priced=candidates.filter(p=>price&&price>0&&p.price===price);
  const suggestion=label(item)!=="costilla"&&priced.length===1?priced[0]:undefined;
  return {candidates,product:explicit?first:suggestion};
}
export const MAX_CENTS = 1_000_000_000_000n;
export function integer(value: unknown, max: bigint, positive = false): bigint {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(value) ||
    value.length > 16
  )
    throw new Error("INVALID_QUANTITY");
  const result = BigInt(value);
  if (result > max || (positive && result === 0n))
    throw new Error("QUANTITY_OUT_OF_RANGE");
  return result;
}
export const grams = (value: unknown) => integer(value, MAX_GRAMS, true);
export const cents = (value: unknown) => integer(value, MAX_CENTS);
export function lineTotal(weight: unknown, price: unknown): string {
  const total =
    (grams(weight) * integer(price, MAX_CENTS, true) + 500n) / 1000n;
  if (total > MAX_CENTS) throw new Error("TOTAL_OUT_OF_RANGE");
  return total.toString();
}
export function sumCents(values: readonly string[]): string {
  const total = values.reduce((sum, value) => sum + cents(value), 0n);
  if (total > MAX_CENTS) throw new Error("TOTAL_OUT_OF_RANGE");
  return total.toString();
}
export function decimalToInteger(value: unknown, places: 2 | 3): string {
  if (typeof value !== "string" || value.length > 20)
    throw new Error("INVALID_DECIMAL");
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(value);
  if (!match || (match[2]?.length ?? 0) > places)
    throw new Error("INVALID_DECIMAL");
  const result = (
    BigInt(match[1]!) * 10n ** BigInt(places) +
    BigInt((match[2] ?? "").padEnd(places, "0"))
  ).toString();
  integer(result, places === 3 ? MAX_GRAMS : MAX_CENTS);
  return result;
}
