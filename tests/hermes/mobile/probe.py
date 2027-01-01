"""Offline characterization of a trusted checkout's actual plugin_choices module."""
from pathlib import Path
from runpy import run_path
import sys

sys.path.insert(0, str(Path(sys.argv[1]).resolve()))
choices = run_path(str(Path(sys.argv[1]) / "hermes_cli" / "plugin_choices.py"))
plugin = run_path(str(Path(__file__).resolve().parents[3] / "plugins" / "hermes-comercio" / "mobile.py"))


class Context:
    ask_choice = staticmethod(choices["ask_choice"])

    def register_command(self, name, handler, **kwargs):
        setattr(self, name, handler)


ctx = Context()
plugin["register_mobile"](ctx, None)
assert callable(ctx.ensayocaja)
assert callable(ctx.cajamovil)
assert callable(ctx.pruebacaja)
for answers, expected in [
    (["sale","0","500","pay","cash","5000","finish"], "change $30.00"),
    (["sale","1","2","pay","card","finish"], "Sale $10.00"),
    (["cancel"], "canceled"),
]:
    it = iter(answers)
    ctx.ask_choice = lambda question, options: next(it)
    assert expected in ctx.practicepos()
    assert next(it, None) is None
del ctx.ask_choice
results = []
for response in ["review", "Review", "REVIEW", None]:
    with choices["bind_asker"](lambda question, labels: response):
        results.append(ctx.testpos())
assert results[0] == results[1] == results[2] and "review" in results[0]
assert "No valid selection" in results[3]
assert "verified register" in ctx.mobilepos(session_id="test")
assert "vínculo verificado" in ctx.cajamovil(session_id="test")
with choices["bind_asker"](lambda question, labels: "Revisar"):
    assert "Selector recibido" in ctx.pruebacaja()
for command, expected in [(ctx.ensayocaja, "cambio $30.00"), (ctx.practicepos, "change $30.00")]:
    answers = iter(["sale","0","500","pay","cash","5000","finish"])
    ctx.ask_choice = lambda title, options: next(answers)
    assert expected in command()
del ctx.ask_choice
snapshot = dict(historical=True, name="Ejemplo",
                products=[dict(name="Arroz", family="Granos", saleUnit="kg", price=4000)],
                lots=[dict(name="Lote A", grams=1234)])
seen = []
answers = iter(["catalog", "0", "0", "home", "lots", "0", "exit"])
def choose_history(title, options):
    seen.append(title)
    answer = next(answers)
    assert answer in [option["value"] for option in options]
    return answer
ctx.ask_choice = choose_history
assert "No changes" in plugin["historical_menu"](ctx, snapshot)
assert any("$40.00/kg" in title for title in seen)
assert any("Lote A · 1.234 kg" in title for title in seen)
answers = iter(["catalog", "0", "0", "exit"])
seen.clear()
es_history = plugin["_in_language"]("es", plugin["historical_menu"])
assert "Sin cambios" in es_history(ctx, snapshot)
assert any("HISTÓRICO" in title for title in seen)
assert any("Arroz" in title and "$40.00/kg" in title for title in seen)
assert plugin["_t"]("Cash") == "Cash"
try:
    plugin["historical_menu"](ctx, dict(snapshot, historical=False))
except plugin["Stop"]:
    pass
else:
    raise AssertionError("Live data must be rejected")
print("Hermes controls verified. Text and button labels return the same value.")
