"""Offline characterization of a trusted checkout's actual plugin_choices module."""
from pathlib import Path
from runpy import run_path
import sys

choices = run_path(str(Path(sys.argv[1]) / "hermes_cli" / "plugin_choices.py"))
plugin = run_path(str(Path(__file__).resolve().parents[3] / "plugins" / "hermes-comercio" / "mobile.py"))


class Context:
    ask_choice = staticmethod(choices["ask_choice"])

    def register_command(self, name, handler, **kwargs):
        setattr(self, name, handler)


ctx = Context()
plugin["register_mobile"](ctx, None)
assert ctx.practicepos is ctx.ensayocaja
assert ctx.mobilepos is ctx.cajamovil
assert ctx.testpos is ctx.pruebacaja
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
        results.append(ctx.pruebacaja())
assert results[0] == results[1] == results[2] and "review" in results[0]
assert "No valid selection" in results[3]
assert "verified register" in ctx.cajamovil(session_id="test")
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
try:
    plugin["historical_menu"](ctx, dict(snapshot, historical=False))
except plugin["Stop"]:
    pass
else:
    raise AssertionError("Live data must be rejected")
print("Hermes controls verified. Text and button labels return the same value.")
