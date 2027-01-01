# Hermes Commerce en español

[English](README.md) · Español

Administra un negocio que vende por peso, por pieza o de ambas formas. Puedes recibir mercancía, preparar pedidos, revisar las existencias y comparar el efectivo de la caja con las ventas de la jornada.

**Versión preliminar.** Usa datos ficticios. La caja móvil con ventas reales y la primera instalación sin asistencia siguen pendientes de validación. Los importes se calculan en pesos mexicanos y el día comercial usa el horario de la Ciudad de México.

## Cambiar de idioma

1. Abre **My business** en Hermes Desktop. En la parte superior del panel elige **Panel language → Español**. Puedes hacerlo antes de configurar el negocio. El cambio se guarda en este dispositivo y puedes volver a **English** desde **Idioma del panel**.
2. Para que el asistente también te responda en español, entra en **Configuración → Mis preferencias → Idioma de las respuestas**. Elige **Español**, revisa la propuesta y confirma. Si usas el agente independiente, escribe «Háblame en español».
3. En la vista móvil de práctica usa **/ensayocaja**. Para explorar el catálogo histórico de ejemplo usa **/comercio**. El complemento independiente ofrece **/existencias arroz** cuando ya está vinculado al negocio local.

Los nombres de productos, documentos, saldos y precios se conservan. Algunos menús del propio Hermes, herramientas de mantenimiento y diagnósticos técnicos siguen en inglés.

## Primera tienda de práctica

Si ya tienes Hermes, puedes pedirle lo siguiente.

> Revisa los requisitos de este repositorio y guíame en español para crear una tienda de práctica. Conserva mis perfiles y datos actuales. Quiero empezar con el panel sin IA.

Si prefieres preparar el entorno desde la terminal, consulta los [requisitos de instalación](installer/README.md) y ejecuta `bash start.sh --lang es` desde la carpeta del proyecto. La opción **1** abre el panel sin IA. La **4** permite practicar una venta en una tienda desechable. La **6** detiene el servicio. Para evaluar una tienda persistente separada, usa `bash start.sh --lang es --desktop` con una carpeta nueva. El idioma del menú inicial es independiente del panel.

## Un ejemplo de venta

Abre **/ensayocaja** y elige **Vender → Arroz → 500 g**. A $40 por kilo el total es $20. Si recibes $50 en efectivo, debes devolver $30. Terminar la práctica no registra una venta real.

Con el panel completo, importa un catálogo de ejemplo desde una hoja CSV o XLSX, comprueba las unidades y revisa los orígenes del inventario. Si varios productos consumen la misma mercancía, cuéntala una sola vez. Un saldo desconocido requiere verificarse. Un corte histórico sirve para consultar datos anteriores y mantiene la caja deshabilitada.

## Colaborar

Para proponer otro idioma, consulta la [guía de contribución](CONTRIBUTING.md#adding-a-language). Puedes aportar ejemplos de vocabulario de tu región sin compartir datos de clientes ni documentos reales.
