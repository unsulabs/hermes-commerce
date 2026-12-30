export function validateTicket(v) {
  if (v?.estado === 'repetir') return {estado:'repetir'};
  const amount = x=>Number.isSafeInteger(x) && x>0 && x<=100000000;
  if(v?.estado!=='venta'||!amount(v.total)||!Array.isArray(v.lineas)||!v.lineas.length||v.lineas.length>100) throw Error();
  const lineas=v.lineas.map(({nombre,gramos,piezas,precio,importe})=>{
    if(typeof nombre!=='string'||!nombre.trim()||nombre.length>90||!amount(importe)||
      !(gramos===null||amount(gramos))||!(precio===null||amount(precio))) throw Error();
    if(piezas!==undefined){
      if(gramos!==null||!amount(piezas)||!amount(precio)||piezas*precio!==importe)throw Error();
      return {nombre,piezas,precio,importe};
    }
    if(gramos && precio && Math.round(gramos*precio/1000)!==importe) throw Error();
    return {nombre,gramos,precio,importe};
  });
  if(lineas.reduce((a,b)=>a+b.importe,0)!==v.total) throw Error();
  return {estado:'venta',lineas,total:v.total};
}
