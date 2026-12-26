import java.io.*;
import java.util.*;

class MspdiProbe {
  static Object call(Object o, String name) throws Exception {
    return o.getClass().getMethod(name).invoke(o);
  }
  public static void main(String[] args) throws Exception {
    boolean pl = args[0].equals("pl");
    String pkg = pl ? "net.sf.mpxj." : "org.mpxj.";
    int failures = 0;
    for (int i=1; i<args.length; i++) {
      File file = new File(args[i]);
      System.out.println(file.getName());
      try {
        Object reader = Class.forName(pl ? "com.projectlibre.core.pm.exchange.ImprovedMSPDIReader" : pkg+"mspdi.MSPDIReader").getConstructor().newInstance();
        Object p = reader.getClass().getMethod("read",File.class).invoke(reader,file);
        if (file.getName().startsWith("10-")) {
          Object props;
          try { props = call(p, "getProjectProperties"); }
          catch (NoSuchMethodException legacy) { props = call(p, "getProjectHeader"); }
          for (String key : List.of("ScheduleFrom", "StartDate", "FinishDate")) {
            try { System.out.println(key + "=" + call(props, "get" + key)); }
            catch (NoSuchMethodException missing) { System.out.println(key + "=unavailable"); }
          }
        }
        for (String group : List.of("Tasks","Resources","Calendars","ResourceAssignments")) {
          for (Object row : (Iterable<?>)call(p,"get"+group)) {
            StringJoiner line = new StringJoiner(" ",group+" ","");
            for (String key : List.of("UniqueID","Name","Start","Finish","Duration","Cost","FixedCost","ActualCost","RemainingCost","BaselineCost","StandardRate","Units","CalendarUniqueID","ParentID")) {
              try {
                Object value=call(row,"get"+key);
                if(value!=null) line.add(key+"="+value);
              } catch(NoSuchMethodException ignored) {}
            }
            if (group.equals("Calendars")) {
              Object parent = call(row,"getParent");
              if (parent != null) line.add("parent="+call(parent,"getUniqueID"));
              line.add("exceptions="+((List<?>)call(row,"getCalendarExceptions")).size());
            }
            if (group.equals("Tasks")) {
              line.add("links="+((List<?>)call(row,"getPredecessors")).size());
              if (file.getName().startsWith("07") && call(row,"getUniqueID").toString().equals("1")) {
                for (var pair : Map.of("Cost",600,"FixedCost",600,"ActualCost",350,"RemainingCost",250,"BaselineCost",500).entrySet()) {
                  if (((Number)call(row,"get"+pair.getKey())).doubleValue()!=pair.getValue()) throw new AssertionError(pair);
                }
              }
            }
            System.out.println(line);
          }
        }
        Object writer=Class.forName(pkg+"mspdi.MSPDIWriter").getConstructor().newInstance();
        File output = new File(args[0]+"-"+file.getName());
        if (!output.createNewFile()) throw new IOException("Output already exists");
        writer.getClass().getMethod("write",p.getClass(),File.class).invoke(writer,p,output);
      } catch(Throwable t) {
        while(t.getCause()!=null) t=t.getCause();
        failures++;
        t.printStackTrace();
      }
    }
    if (failures != 0) throw new AssertionError(failures+" failures");
  }
}
