# Hermes Commerce

[English](README.md) · Español

**¿Qué vendiste hoy? ¿Cuánta mercancía te queda? ¿Cuánto efectivo debería haber en la caja?**

Hermes Commerce te ayuda a responder esas preguntas mientras atiendes tu negocio. Desde el panel puedes recibir mercancía, tomar pedidos, cobrar y cerrar el turno. Si activas el chat, puedes pedirle a Hermes que consulte tus registros o prepare un cambio para que tú lo revises.

[Encuentra tu giro](#encuentra-tu-giro) · [Sigue una venta](#sigue-una-venta-hasta-el-cierre) · [Pruébalo con Hermes](#pruébalo-con-hermes) · [Explora la caja móvil](MOBILE.md)

> [!IMPORTANT]
> **Versión preliminar · Inglés y español · MIT**
>
> Usa datos ficticios para probar los flujos. La versión de escritorio ofrece más funciones. En la aplicación oficial de Hermes para celular puedes practicar con la caja y consultar un catálogo de ejemplo en modo de solo lectura mediante una conexión privada. Queda pendiente validar las ventas móviles reales y la primera instalación sin ayuda.

## Cambiar de idioma

El inglés es el idioma inicial. Abre **My business** y elige **Panel language → Español** antes o después de configurar el negocio. El panel recuerda la selección en este dispositivo. Para volver al inglés, elige **Idioma del panel → English**. Se conservan los nombres de productos, precios, saldos y documentos.

Para recibir respuestas en español, entra en **Configuración → Mis preferencias → Idioma de las respuestas**. Elige **Español**, revisa la propuesta y confirma. Si usas el agente independiente, escribe «Háblame en español». Algunos menús de Hermes, herramientas de mantenimiento y diagnósticos técnicos siguen en inglés.

Los ejemplos de esta guía usan el proyecto completo. El agente de chat independiente trabaja con las cifras que le proporcionas. El complemento independiente permite ensayar una venta y, si ya lo vinculaste a una tienda local, consultar el inventario con `/existencias arroz`.

## Encuentra tu giro

Empieza por contarle a Hermes **cómo vendes y qué sale del inventario**. Durante la configuración, describe con tus palabras una venta típica. Si las opciones de cafetería o carnicería no encajan, selecciona **Otro giro** y describe tu negocio.

| Tu negocio | Una pregunta del día a día | Cómo resolverla con Hermes Commerce |
| --- | --- | --- |
| 🥩 Carnicería o pescadería | «¿Cuánto de lo que recibí hoy se convirtió en cortes para vender?» | Recibe el lote por peso. Registra los cortes obtenidos, cuánto pesaron y la merma. Revisa cuánto del costo del lote has recuperado. |
| ☕ Cafetería o tostador de café | «¿Puedo cobrar café a granel y cajas de filtros en el mismo ticket?» | Pesa el café, indica el número de cajas y cobra todo junto. Consulta por separado los kilos y las cajas que quedan. |
| 🥖 Panadería o pequeño productor de alimentos | «¿Esta tanda rindió lo que decía la receta?» | Guarda la receta y el rendimiento esperado. Registra los ingredientes que usaste, el peso final y la merma. Consulta versiones anteriores de la receta. |
| 🌾 Tienda a granel, especiería o tienda de alimento para mascotas | «¿Estamos contando dos veces el mismo costal?» | Vincula los productos que salen de la misma mercancía. Cuenta cada lote físico una sola vez y registra los traslados de la bodega al mostrador. |
| 🔩 Ferretería o tienda de manualidades | «Vendemos tornillos por peso y brocas por pieza. ¿Qué hace falta pedir?» | Cuenta cada producto en su propia unidad. Define existencias mínimas por ubicación y revisa los avisos de inventario bajo. |
| 💐 Florería o tienda de regalos | «¿Qué pedidos están listos para recoger y cuáles ya se pagaron?» | Sigue cada pedido desde la preparación hasta la entrega. Envíalo a caja y comprueba el pago por separado. |
| 🧴 Estética, taller de reparación o estudio | «¿Cuántas botellas de champú vendimos esta semana?» | Lleva el control de productos como champú, refacciones o materiales de arte. Vincula las ventas con las fichas de clientes y programa recordatorios de seguimiento. |

**¿Te sirve para tu negocio?** Puedes vender por kilogramo, gramo o pieza entera. Un paquete cerrado puede contarse como una pieza. Los importes se manejan en pesos mexicanos (MXN) y las jornadas siguen el horario de la Ciudad de México. Si ofreces servicios, puedes controlar los productos e insumos. Para citas, horas facturables o nómina necesitarás otra herramienta.

## Sigue una venta hasta el cierre

Imagina que atiendes una cafetería. Abres con **\$500** en caja, **5 kg** de café y **12 cajas** de filtros. Tu primer cliente compra 250 g de café y dos cajas.

| Producto del ticket | Cantidad | Precio | Importe |
| --- | ---: | ---: | ---: |
| Café en grano | 0.250 kg | \$320/kg | \$80 |
| Filtros de papel | 2 cajas | \$35/caja | \$70 |
| **Total** | | | **\$150** |

El cliente te entrega **\$200**. La caja indica que debes devolver **\$50 de cambio**. Revisa las cantidades, el origen de las existencias y el pago. Confirma la venta en el panel.

| Café restante | Cajas de filtros restantes | Efectivo esperado en caja |
| ---: | ---: | ---: |
| **4.750 kg** | **10** | **\$650** |

Esas son las cifras esperadas si no hubo más movimientos. Si al cierre cuentas \$630, hay un **faltante de \$20**. Abre el ticket, verifica el medio de pago y revisa los retiros y pagos en efectivo a proveedores antes de cerrar el turno.

## ¿Qué puedes hacer durante la jornada?

Abre cada apartado para ver cómo funciona.

<details>
<summary><strong>📦 Recibir mercancía y controlar los pagos a proveedores</strong></summary>

Registra el proveedor, la referencia de entrega, las cantidades, el costo y el destino. Si solo pagas una parte de la factura, registra el abono y consulta el saldo pendiente. Al cuadrar la caja, revisa por separado las compras y los pagos.

</details>

<details>
<summary><strong>⚖️ Contar existencias, mover mercancía y aclarar diferencias</strong></summary>

Registra el conteo físico por lote o por pieza. Si el sistema indica 13 cajas y encuentras 12, revisa la diferencia antes de ajustar el saldo. Si la caja que falta se llevó al exhibidor, registra un traslado entre ubicaciones. Cuando transformes mercancía, registra cuánto entró, cuánto obtuviste y cuánto se perdió.

</details>

<details>
<summary><strong>🧾 Combinar medios de pago, revisar tickets y corregir ventas</strong></summary>

Divide una venta entre efectivo, tarjeta y transferencia. Deja pendiente una transferencia hasta comprobarla. Revisa las partidas de cada ticket escaneado antes de usarlas. Si se interrumpe el cobro, busca la referencia del ticket original antes de volver a intentarlo. Puedes marcar una venta para revisión o revisar una corrección en el panel.

</details>

<details>
<summary><strong>🤝 Atender clientes, organizar pedidos y administrar al equipo</strong></summary>

Guarda los datos del cliente, su permiso de contacto y un recordatorio. Vincula una venta anterior con la ficha correcta. Sigue cada pedido durante la preparación, entrega y cobro. Desde el panel de administración puedes asignar cajas, gestionar operadores y retirar accesos. Mantén privada la cuenta del propietario.

</details>

<details>
<summary><strong>📊 Revisar la semana y planear el siguiente pedido</strong></summary>

Elige un periodo para consultar ventas netas, medios de pago, cantidades vendidas y deudas pendientes. Filtra por producto para encontrar los tickets correspondientes. Si buscas café, el total vendido incluye el ticket completo, incluso si también llevaba filtros. El total de unidades solo incluye las partidas de café. Descarga el detalle en CSV para revisarlo.

</details>

## ¿Qué puedo preguntarle a Hermes?

Con el chat activado, prueba estas preguntas usando nombres de tu catálogo de ejemplo.

| Pídele a Hermes | Qué conviene revisar |
| --- | --- |
| «¿Cuánto café en grano hay disponible?» | El producto, la unidad y el origen de las existencias. |
| «Prepara una venta de 250 g de café y dos cajas de filtros. El cliente me dio 200 pesos en efectivo». | El ticket propuesto, el efecto en inventario y el cambio antes de confirmar. |
| «Se cortó la conexión. ¿Quedó registrada la venta?» | Dale a Hermes la referencia del ticket original para que compruebe el resultado antes de volver a cobrar. |
| «Muéstrame las ventas y las deudas pendientes de la semana pasada». | El periodo, los totales registrados y cualquier información que falte. |

**Tú decides qué se registra.** Hermes puede consultar registros, preparar un borrador y simular su efecto. Revisa y confirma los cambios en el panel. También puedes usar el panel sin pagar por consultas a un modelo.

## Pruébalo con Hermes

Abre una copia de confianza de este repositorio en Hermes Agent y pega la siguiente petición. Sustituye el ejemplo por una venta que hagas todos los días.

> Lee `.hermes.md` y revisa qué necesita mi computadora. Guíame en español para crear una tienda de práctica con datos ficticios. Tengo una ferretería. Vendo tornillos por peso y brocas por pieza. Ayúdame a configurar los dos productos, recibir mercancía, practicar una venta y comprobar el saldo al cierre. Empieza solo con el panel y conserva mis perfiles actuales.

### ¿Ya tienes una hoja de cálculo?

1. **Importa primero el catálogo.** Usa la [plantilla de productos](installer/README.md#product-catalog) para nombres, grupos, unidades y precios. Deja en blanco los precios desconocidos.
2. **Importa las existencias por separado.** Usa la [plantilla de inventario inicial](installer/README.md#opening-inventory) para cantidades, lotes, fechas, ubicaciones y condiciones de almacenamiento. La lista de productos por sí sola no indica cuánto tienes disponible.
3. **Revisa la vista previa.** Comprueba las diferencias y los totales antes de confirmar. Puedes importar archivos CSV o XLSX de hasta 2 MB con un máximo de 2,000 filas de datos en la primera hoja.

> [!TIP]
> Si quieres consultar un inventario anterior, crea una **tienda de práctica histórica** independiente. Esa elección deshabilita permanentemente las ventas y la apertura de caja en esa tienda. Para practicar cobros, usa una tienda de ejemplo normal.

### Prueba la caja en tu celular

Sigue la [guía de conexión privada](MOBILE.md) para vincular la aplicación oficial de Hermes Agent. Dentro de la aplicación, escribe `/comercio` para explorar productos y lotes de ejemplo o `/ensayocaja` para practicar una venta. Elige **Vender → Arroz → 500 g**. A 40 pesos por kilo, el total es de 20 pesos. Recibe 50 pesos y comprueba que el cambio sea de 30. El ejercicio deja intacta tu tienda de escritorio. Para usar los comandos en inglés, escribe `/commerce` o `/practicepos`.

<details>
<summary><strong>Instalar desde el código fuente o iniciar el panel manualmente</strong></summary>

El equipo principal para esta versión es una Mac con Apple silicon. Necesitas Hermes Agent con su entorno de Python, Python 3.9 o posterior, PostgreSQL 18, Node.js 26 con npm y Go 1.24 o posterior. Consulta la [guía de instalación](installer/README.md) para conocer las rutas, los límites de cada plataforma y los pasos de recuperación. Este repositorio contiene el código fuente. No incluye un instalador binario estable.

Desde la carpeta del proyecto, inicia una tienda de práctica con una carpeta privada nueva para los datos, fuera del repositorio.

```sh
bash start.sh --lang es
```

- El idioma del menú de inicio es independiente del panel. Usa `bash start.sh` para ver el menú en inglés.
- Elige **1** para usar el panel sin IA o **4** para practicar una venta en una tienda desechable.
- Para retomar el trabajo, usa el mismo comando y la misma carpeta. Elige **6** para detener el servicio antes de desconectar el disco.
- Para evaluar por separado una tienda persistente, usa `bash start.sh --lang es --desktop` con una tienda nueva y datos ficticios. El identificador del perfil sigue siendo `comercio` por compatibilidad.

</details>

## Tus datos y costos

- **Almacenamiento local.** La base de datos funciona en tu computadora. Guarda los datos privados fuera del repositorio. Lee la [guía de seguridad](SECURITY.md) antes de conectar dispositivos.
- **IA opcional.** El chat puede enviar información del negocio al proveedor que elijas. Revisa primero los datos y costos. Puedes usar DeepSeek V4.1 Flash mediante OpenCode Go o una suscripción compatible de OpenAI. La práctica móvil funciona sin clave de modelo.
- **Recuperación.** Se comprobó la recuperación cifrada entre dos bases independientes en una Mac con un volumen de almacenamiento separado. Falta probar el cambio a otra computadora física. Consulta la [guía de respaldos y recuperación](installer/README.md#backups-alerts-and-moving-a-store) antes de migrar.

---

[Colaborar](CONTRIBUTING.md) · [Añadir un idioma](CONTRIBUTING.md#adding-a-language) · [Licencia MIT](LICENSE) · [Avisos de terceros](THIRD_PARTY_NOTICES.md) · [Inventario de dependencias](sbom.json) · [Manifiesto de archivos](source-manifest.json)

Hermes Agent y las demás dependencias son proyectos independientes. La licencia MIT cubre el código propio de este proyecto.
