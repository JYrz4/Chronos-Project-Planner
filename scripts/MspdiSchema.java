import jakarta.xml.bind.*;
import javax.xml.transform.stream.StreamResult;
import java.io.File;
class MspdiSchema {
  public static void main(String[] args) throws Exception {
    try (var stream = new java.io.FileOutputStream("mpxj.xsd")) {
      JAXBContext.newInstance("org.mpxj.mspdi.schema").generateSchema(new SchemaOutputResolver() {
        public StreamResult createOutput(String namespace, String name) throws java.io.IOException {
          var out = new StreamResult(stream);
          out.setSystemId(new File("mpxj.xsd"));
          return out;
        }
      });
    }
    var factory = javax.xml.validation.SchemaFactory.newInstance(javax.xml.XMLConstants.W3C_XML_SCHEMA_NS_URI);
    factory.setProperty(javax.xml.XMLConstants.ACCESS_EXTERNAL_DTD, "");
    factory.setProperty(javax.xml.XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
    var schema = factory.newSchema(new File("mpxj.xsd"));
    for (String file : args) {
      schema.newValidator().validate(new javax.xml.transform.stream.StreamSource(new File(file)));
      System.out.println("OK "+new File(file).getName());
    }
  }
}
