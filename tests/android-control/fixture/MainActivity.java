package sample.catalog;
import android.app.*;
import android.view.*;
import android.widget.*;
import android.os.*;
public class MainActivity extends Activity {
 public void onCreate(Bundle state){super.onCreate(state); menu(false);}
 void menu(boolean inside){
  boolean help = getPackageName().equals("sample.help");
  String section = help ? "Справка" : "Купоны";
  LinearLayout box = new LinearLayout(this);
  box.setOrientation(LinearLayout.VERTICAL);
  box.setPadding(20,160,20,20);
  TextView title = new TextView(this);
  title.setText(inside ? section : "Меню");
  title.setTextSize(25); box.addView(title);
  Button b=new Button(this);b.setText(inside ? "Назад" : section);b.setAllCaps(false);
  b.setOnClickListener(v->menu(!inside));box.addView(b);
  if(inside){
   EditText search = new EditText(this);search.setId(R.id.search);search.setHint("Поиск");search.setInputType(1);box.addView(search);
   if (!help) { TextView card=new TextView(this);card.setText("Острые крылья 5 шт., сырный соус · 240 ₽");card.setTextSize(21);box.addView(card); }
  }
  if (getPackageName().equals("sample.blocked")) b.setText("Оплатить");
  setContentView(box);
 }
}
