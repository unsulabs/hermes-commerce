import {validateTicket} from './ticket.mjs';

const normalize = s => s.normalize('NFD').replace(/\p{M}/gu,'').toUpperCase().replace(/\s+/g,' ').trim();
const cents = text => Number(text.replace(/[.,]/,''));
const card = /\b(?:VOUCHER|TRANSFERENCIA|SPEI|CLABE|RASTREO|ABONO|CUENTA BANCARIA|AUTORIZACION|AUTORIZADO|TARJETA|FIRMA DEL CLIENTE|PAGARE INCONDICIONALMENTE|MERCADO\s*PAGO|DEBITO|CREDITO|MASTER\s*CARD|VISA|AMEX|NFC|AID|APROBAD[AO]|TERMINAL|CONTACTLESS|BANAMEX|BBVA|BANORTE|CLIP)\b|\bOPERACION\s*#|\*{3,}\s*\d{4}/;

// Only classify the page here. A low-confidence layout must not veto a sale
// just because the local engine could not reconstruct the table.
export function safeSaleContext(text){
 // TSV flattens adjacent lines. Keep the day of a printed date separate
 // from a phone number above it when checking for account numbers.
 const full=normalize(text).replace(/ (\d{1,2}\/[A-Z0-9]{2,3}\/\d{2,4})\b/g,' | $1');
 if(card.test(full)||/\b(?:COMPROBANTE|BANCO|BANCARIA|SANTANDER|HSBC|BANREGIO|CITIBANAMEX|APPROVED|AUTH CODE|SALDO DISPONIBLE|COMPRA|FACTURA|PROVEEDOR|CUENTA|PAGARE|CANCELAD[AO]|DEVOLUCION|RFC|CURP|TITULAR|EMAIL)\b|(?:\d[ -]?){13,19}|[X*•]{4,}\s*\d{4}|@/.test(full))return false;
 if((full.match(/\bTOTAL\b(?!\s*KG)/g)??[]).length>1)return false;
 return true;
}
// An isolated OCR token "\@" can be background texture. Never strip an
// address, a bare @, a second marker, or a payment warning. Require both
// views to agree on the full numeric row and the two printed totals.
export function corroboratedSale(full,detail){
 if(!salePage(detail))return false;
 if(safeSaleContext(full))return true;
 if(/\\@\s*[\w.-]+\s*\.\s*[a-z]{2,}/i.test(full))return false;
 const cleaned=full.replace(/(?:^|\s)\\@(?=\s|$)/,' ');
 if(cleaned===full||!salePage(cleaned))return false;
 const cells=s=>s.match(/\b\d+[.,]\d{2,3}\b/g)?.map(n=>n.replace(',','.'))??[];
 const a=cells(cleaned),b=cells(detail);
 return a.length===5&&a.length===b.length&&a.every((v,i)=>v===b[i])&&
   /^\d+\.\d{3}$/.test(a[0])&&a[0]===a[4]&&a[2]===a[3]&&
   Math.round(cents(a[0])*cents(a[1])/1000)===cents(a[2])&&
   [cleaned,detail].every(t=>/\bTOTAL\s*\(\s*1\s*\)/i.test(t)&&/\bTOTAL\s+KG\b/i.test(t));
}
export function salePage(text){
 if(!safeSaleContext(text))return false;
 const full=normalize(text);
 return (/\b\d+[.,]\d{3}\b/.test(full)||/\b[1-9]\d*\s*(?:PZAS?|PIEZAS?)\b/.test(full)&&/\bTOTAL\b/.test(full))&&/\b\d+[.,]\d{2}\b/.test(full)&&
    /\b(?:ART|KG|TOTAL|CARNICERIA)\b/.test(full);
}

// Vision may put price and amount above the weight, and the total before its label.
function readColumns(rows){
 // The OCR can emit two adjacent header blocks in reverse order.
 const reversed=rows.findIndex((r,i)=>
   (/^KG [$S]\s*\/\s*KG(?: \$)?$/.test(r)&&/^ART\.?$/.test(rows[i+1]??''))||
   (/^[$S]\s*\/\s*KG(?: \$)?$/.test(r)&&/^ART\.? KG$/.test(rows[i+1]??'')));
 if(reversed>=0)rows=[...rows.slice(0,reversed),'ART KG $/KG',...rows.slice(reversed+2)];
 // Vision may read the currency glyph as S only in the ART header.
 // Vision can place the kg column label below the other column titles.
 // Only join adjacent header cells, never discard a product or amount.
 const split=rows.findIndex((r,i)=>/^ART\.? [$S]\s*\/\s*KG(?: \$)?$/.test(r)&&/^°?KG$/.test(rows[i+1]??''));
 if(split>=0)rows=[...rows.slice(0,split),'ART KG $/KG',...rows.slice(split+2)];
 const start=rows.findIndex(r=>/^ART\.? °?KG [$S]\s*\/\s*KG(?: \$)?$/.test(r));
 if(start<0)return null;
 const end=rows.findIndex((r,i)=>i>start&&/\bTOTAL\s*\(\s*\d+\s*\)/.test(r));
 if(end<0)return null;
 const count=Number(rows[end].match(/\(\s*(\d+)\s*\)/)[1]);
 const body=rows.slice(start+1,end);
 // Detached currency label immediately below a complete price header.
 if(body[0]==='$'&&/KG$/.test(rows[start]))body.shift();
 const inline=/\d+[.,]\d{2}\b/.test(rows[end]);
 const totals=(inline?rows[end]:body.at(-1))?.match(/\b\d+[.,]\d{2}\b/g)??[];
 const weight=rows[end+1]?.replace(/^TOTAL KG\s+/,'');
 if(!count||totals.length!==1||!weight||!/^\d+[.,]\d{3}$/.test(weight))return null;
 if(!inline)body.pop();
 // A dotted rule before TOTAL must not swallow another item or a number.
 if(/^[- •.]{2,}$/.test(body.at(-1)??''))body.pop();
 const lineas=[];
 while(body.length){
   const item=body.shift().match(/^(?:(\d+)\.? )?([A-Z][A-Z .\/-]{1,89})$/);
   if(!item||card.test(item[2])||(item[1]&&Number(item[1])!==lineas.length+1))return null;
   // A stray dot before the amount is safe only in the third column.
   // validateTicket still requires weight × price, the sum and the printed total.
   if(body.length)body[0]=body[0].replace(/^(\d+[.,]\d{3} \d+[.,]\d{2} )(?:\.|• )(\d+[.,]\d{2})$/,'$1$2');
   const cells=[];
   while(body.length&&/^\d+[.,]\d{2,3}( \d+[.,]\d{2,3})*$/.test(body[0]))cells.push(...body.shift().split(' '));
   const kg=cells.filter(x=>/[.,]\d{3}$/.test(x)),money=cells.filter(x=>/[.,]\d{2}$/.test(x));
   if(kg.length!==1||money.length!==2)return null;
   lineas.push({nombre:item[2],gramos:cents(kg[0]),precio:cents(money[0]),importe:cents(money[1])});
 }
 if(lineas.length!==count||lineas.reduce((n,l)=>n+l.gramos,0)!==cents(weight))return null;
 try{return {...validateTicket({estado:'venta',lineas,total:cents(totals[0])}),local:true}}catch{return null}
}

// A scale print can have margin noise between the label and its numeric row.
// Only relax typography. Count, order, three cells, both totals and cents must agree.
export function recoverScale(text){
 const full=normalize(text);
 if(!/\b(?:BASCULA DE ENSAYO)\b/.test(full)||card.test(full)||
    /\b(?:COMPROBANTE|BANCO|BANCARIA|COMPRA|FACTURA|PROVEEDOR|CANCELAD[AO]|RECHAZAD[AO]|DEVOLUCION|DESCUENTO|PAGO|CAMBIO|SALDO)\b|(?:\d[ -]?){13,19}/.test(full))return;
 // A narrow receipt may split the price header and place the amount above
 // weight and unit price. Reassemble only adjacent, unambiguous numeric cells.
 const rows=text.split('\n').map(r=>r.trim()).filter(Boolean)
   .join('\n')
   .replace(/^[$S]\/KG(?: +\$)?\nART\.? +KG$/gim,'ART KG $/KG')
   .replace(/^(\d+[.,]\d{2})\n(\d+[.,]\d{3} +\d+[.,]\d{2})$/gm,'$2 $1')
   .replace(/^(ART +KG +[$S]\/KG(?: +\$)?)\n\)$/gim,'$1')
   .split('\n');
 const matches=re=>rows.flatMap((r,i)=>re.test(normalize(r))?[i]:[]);
 const headers=matches(/^[A-Z.]{1,8} KG [$S] *\/ *KG(?: [$S])?$/);
 const ends=matches(/^TOTAL KG \d+[.,]\d{3}(?: [A-Z]{1,2})?$/);
 if(headers.length!==1||ends.length!==1||ends[0]<=headers[0]+2||
    matches(/\bTOTAL KG\b/).length!==1||matches(/^\d+[.,]\d{3} /).some(i=>i<headers[0]||i>ends[0]))return;
 const summary=normalize(rows[ends[0]-1]).match(/^[T1I][O0][T7][A4][L1I]? *\( *(\d{1,3}) *\)? +\$?(\d+[.,]\d{2})(?: [A-Z]{1,2})?$/);
 if(!summary||rows.some((r,i)=>i!==ends[0]-1&&i!==ends[0]&&/\bTOTAL\b/.test(normalize(r))))return;
 const lines=[];
 let label,noise=0;
 for(const raw of rows.slice(headers[0]+1,ends[0]-1)){
   const row=normalize(raw);
   if(/^(?:[A-Z]{1,2}|[.·|•-]+)$/.test(row)&&++noise<=2)continue;
   if(!label){
     const item=raw.match(/^["'“”|]?\s*(\d{1,3})[.]?\s+([A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ ./-]{1,89}?)(?:\s{3,}[a-z]{1,2})?$/);
     if(!item||Number(item[1])!==lines.length+1)return;
     label=normalize(item[2]);noise=0;
   }else{
     const cells=row.match(/^(\d+[.,]\d{3}) \$?(\d+[.,]\d{2}) \$?(\d+[.,]\d{2})$/);
     if(!cells)return;
     lines.push({nombre:label,gramos:cents(cells[1]),precio:cents(cells[2]),importe:cents(cells[3])});
     label=null;noise=0;
   }
 }
 const weight=cents(normalize(rows[ends[0]]).split(' ')[2]);
 if(label||lines.length!==Number(summary[1])||weight!==lines.reduce((n,l)=>n+l.gramos,0))return;
 try{return validateTicket({estado:'venta',lineas:lines,total:cents(summary[2])})}catch{return}
}

// Fail closed on ambiguous pages. The local parser uses only the printed sale table.
export function inspectSale(doc,localDocument=false){
 const full=normalize(doc.pages.flatMap(p=>[p.content,...(p.fragments||[])]).join(' '));
 const payment=card.test(full)||/\b(?:COMPROBANTE|BANCO|BANCARIA|SANTANDER|HSBC|BANREGIO|CITIBANAMEX|APPROVED|AUTH CODE|SALDO DISPONIBLE|COMPRA|FACTURA|PROVEEDOR)\b|(?:\d[ -]?){13,19}|[X*•]{4,}\s*\d{4}/.test(full);
 const totals=full.match(/\bTOTAL\b(?!\s*KG)/g)||[];
 const mixed=payment||totals.length>1;
 const blocked={estado:'documento',reason:mixed?'payment':'uncertain'};
 if(doc.kind!=='Ticket'||doc.duplicates.length||!doc.pages.length)return blocked;
 if(doc.pages.length===1){
   const rows=doc.pages[0].content.split('\n').map(normalize);
   if(mixed&&/\b(?:CANCELAD[OA]|RECHAZAD[OA]|DECLINAD[OA]|NO APROBAD[OA])\b/.test(full))return blocked;
   const voucher=rows.findIndex(r=>/^TOTAL\s+\$\s*\d+[.,]\d{2}$/.test(r));
   const voucherHead=rows.slice(0,voucher).join(' ');
   const split=localDocument&&payment&&totals.length===2&&voucher>=0&&
     /\b(?:VISA|MASTERCARD|DEBITO|CREDITO|TARJETA)\b/.test(voucherHead)&&
     /\bAPROBAD[OA]\b/.test(full)&&
     rows.slice(0,voucher).every(r=>!/^ART\b/.test(r))&&
     rows.slice(voucher+1).some(r=>/^TOTAL\s*\(/.test(r));
   if((!mixed||localDocument)&&(totals.length===1||split)){
     const sale=readColumns(split?rows.slice(voucher+1):rows);
     if(sale){
       if(!mixed)return sale;
       const otherTotal=split&&/\b(?:VISA|MASTERCARD|DEBITO|CREDITO|TARJETA)\b/.test(full)
         ?cents(rows[voucher].match(/\d+[.,]\d{2}/)[0]):null;
       return {...sale,mixed:true,otherTotal};
     }
   }
   const header=rows.findIndex(r=>/^ART\.?$/.test(r));
   const body=rows.slice(header+1);
   const end=body.findIndex(r=>/^TOTAL\s*\(/.test(r));
   const total=body[end]?.match(/^TOTAL\s*\(\s*(\d+)\s*\)\s*\$?\s*(\d+[.,]\d{2})$/);
   if(header>=0&&total&&end===2*Number(total[1])&&/\bKG\b/.test(full)){
     const lineas=[];
     for(let i=0;i<end;i+=2){
       const item=body[i].match(/^(\d+) ([A-Z][A-Z .\/-]{1,89}) \$?(\d+[.,]\d{2})$/);
       const weight=body[i+1].match(/^(\d+[.,]\d{3}) \$?(\d+[.,]\d{2})$/);
       if(!item||!weight||Number(item[1])!==lineas.length+1||card.test(item[2]))return blocked;
       lineas.push({nombre:item[2],gramos:cents(weight[1]),precio:cents(weight[2]),importe:cents(item[3])});
     }
     const grams=body[end+1];
     if(grams&&/^\d+[.,]\d{3}$/.test(grams)&&cents(grams)!==lineas.reduce((n,l)=>n+l.gramos,0))return blocked;
     try{
       const sale=validateTicket({estado:'venta',lineas,total:cents(total[2])});
       if(!mixed)return {...sale,local:true};
       const other=rows.slice(0,header).map(r=>r.match(/^TOTAL\s*\$\s*(\d+[.,]\d{2})$/)).filter(Boolean);
       return {...sale,local:true,mixed:true,otherTotal:other.length===1?cents(other[0][1]):null};
     }catch{return blocked}
   }
 }
 if(mixed||totals.length!==1||!/\b(KG|ART|ARTICULO|IMPORTE|CANTIDAD)\b/.test(full)||
    doc.pages.some(p=>!p.content.trim()||p.content.split('\n').length<3))return blocked;
 return null;
}

export async function resolveSale(doc,remote,allowRemote=false){
 const local=inspectSale(doc);
 if(local)return local;
 if(allowRemote!==true)return {estado:'documento',reason:'local-only'};
 // A receipt on one page cannot authorize unrelated attachments on another.
 const table=doc.pages.every(({content})=>{
   const text=normalize(content);
   return /\b(?:ART|ARTICULO|KG|IMPORTE|CANTIDAD)\b/.test(text)&&
     /\b\d+[.,]\d{3}\b/.test(text)&&/\b\d+[.,]\d{2}\b/.test(text);
 });
 if(!table)return {estado:'documento',reason:'uncertain'};
 return remote();
}
