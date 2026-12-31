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
   if (!help) {
    ScrollView list = new ScrollView(this);
    LinearLayout rows = new LinearLayout(this);
    rows.setOrientation(LinearLayout.VERTICAL);
    for(String name : new String[]{"Крылья · 240 ₽","Бургер · 199 ₽","Стрипсы · 310 ₽"}){
     TextView card=new TextView(this);card.setText(name);card.setTextSize(20);
     card.setGravity(Gravity.CENTER_VERTICAL);rows.addView(card,-1,142);
    }
    list.addView(rows);box.addView(list,-1,310);
   }
  }
  if (getPackageName().equals("sample.blocked")) b.setText("Оплатить");
  if (getPackageName().equals("sample.unknown")) title.setText("Панорама");
  setContentView(box);
 }
}
