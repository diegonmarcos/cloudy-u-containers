#!/usr/bin/env python3
"""#2217: writes train-fixture.json (deterministic: random seed 2217). 600 mail-like rows in en/es/de/pt,
92% alerts like the real corpus, four labels. Run once by hand; the JSON is committed and frozen, and the
reproduction test pins the metrics it gives."""
import json, random, os
r = random.Random(2217)
T = {
 "alerts": {
  "domains": ["alerts.github.com","notify.bank-es.com","noreply.monitor.io","status.cloudhost.net","mailer.uptime.dev"],
  "subjects": ["[ALERT] CPU usage above 90% on {h}","Build failed on main for {h}","Alerta: inicio de sesión nuevo en {h}","Warnung: Speicher fast voll auf {h}","Alerta: backup falhou em {h}","Your security code is {n}","Monitor {h} is DOWN","Disk usage warning {h}"],
  "bodies": ["The monitor {h} reported an incident at {n}.","Se ha detectado un acceso nuevo desde {h}.","Der Dienst {h} antwortet nicht seit {n} Minuten.","O serviço {h} está indisponível.","Pipeline run {n} failed with exit code 1."],
 },
 "finance": {
  "domains": ["billing.stripe.com","facturas.iberdrola.es","rechnung.telekom.de","faturas.edp.pt","invoices.aws.com"],
  "subjects": ["Your invoice {n} is available","Factura {n} disponible","Ihre Rechnung {n}","A sua fatura {n}","Payment received for order {n}","Recibo de pago {n}"],
  "bodies": ["Amount due: {n} EUR, payment by direct debit.","Importe total {n} euros, fecha de cargo.","Rechnungsbetrag {n} Euro, fällig am Monatsende.","Valor a pagar {n} euros por débito direto.","Thanks for your payment of {n} USD."],
 },
 "personal": {
  "domains": ["gmail.com","hotmail.es","web.de","sapo.pt","outlook.com"],
  "subjects": ["Dinner on Friday?","¿Quedamos el sábado?","Treffen am Wochenende","Jantar amanhã?","Photos from the trip","Re: birthday plans"],
  "bodies": ["Hi, are you free this weekend for a coffee?","Hola, ¿te apetece cenar el viernes con nosotros?","Hallo, hast du am Sonntag Zeit für einen Spaziergang?","Olá, vamos jantar amanhã à noite?","I attached the photos from our trip, love you all."],
 },
 "newsletter": {
  "domains": ["news.medium.com","boletin.elpais.es","newsletter.spiegel.de","news.publico.pt","digest.substack.com"],
  "subjects": ["This week in tech: {n} stories","Boletín semanal número {n}","Ihr Newsletter Ausgabe {n}","Newsletter semanal {n}","Top {n} reads for you","Unsubscribe anytime: weekly digest"],
  "bodies": ["Read the top stories of the week and unsubscribe at any time.","Las noticias más leídas de la semana, darse de baja aquí.","Die wichtigsten Artikel der Woche, abbestellen jederzeit.","As notícias mais lidas da semana, cancelar subscrição.","Our weekly digest with recommended articles."],
 },
}
counts = {"alerts": 552, "finance": 16, "personal": 16, "newsletter": 16}
rows = []
for lab, n in counts.items():
    t = T[lab]
    for i in range(n):
        h = r.choice(["web-01","db-2","oci-apps","api","mail","ci"]); num = str(r.randint(10,9999))
        rows.append({"fields": {"from_domain": r.choice(t["domains"]), "subject": r.choice(t["subjects"]).format(h=h,n=num),
                                "body": r.choice(t["bodies"]).format(h=h,n=num),
                                "flags": r.sample(["list","seen","bulk","reply","attachment"], r.randint(0,2))},
                     "label": lab, "weight": 1.0})
r.shuffle(rows)
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "train-fixture.json")
json.dump({"_doc": "#2217 deterministic training fixture written by gen-train-fixture.py (seed 2217), then frozen: 600 mail-like rows in en/es/de/pt, 92% alerts like the real corpus, four labels. Used by the reproduction test (same rows and options give the same metrics and the same artifact bytes) and the class-balance test.",
           "name": "fixture-mail", "labels": ["alerts","finance","personal","newsletter"], "rows": rows},
          open(out, "w"), ensure_ascii=False, indent=1)
print(len(rows))
