// Exports one anonymous C function and its assembly at each known offset.
// @category RETEST
import ghidra.app.script.GhidraScript;
import ghidra.app.decompiler.DecompInterface;
import ghidra.program.model.listing.Function;
import java.nio.file.*;

public class RetestExport extends GhidraScript {
    @Override public void run() throws Exception {
        String base=getScriptArgs()[0];
        var dec=new DecompInterface();
        try {
            int n=0;
            for (String line:Files.readAllLines(Path.of(base+".offsets"))) {
                var addr=currentProgram.getMinAddress().add(Long.parseLong(line.trim()));
                disassemble(addr);
                Function f=getFunctionAt(addr);
                if (f==null) f=createFunction(addr,"sample_"+n);
                if (f==null) throw new Exception("missing entry "+addr);
                n++;
            }
            if (!dec.openProgram(currentProgram)) throw new Exception("failed to open program");
            n=0;
            for (String line:Files.readAllLines(Path.of(base+".offsets"))) {
                var addr=currentProgram.getMinAddress().add(Long.parseLong(line.trim()));
                Function f=getFunctionAt(addr);
                var result=dec.decompileFunction(f,30,monitor);
                if (!result.decompileCompleted()) throw new Exception(result.getErrorMessage());
                String code=result.getDecompiledFunction().getC().replace(f.getName()+"(","func0(");
                StringBuilder asm=new StringBuilder();
                for(var ins:currentProgram.getListing().getInstructions(f.getBody(),true))
                    asm.append(ins.getAddress()).append(": ").append(ins).append("\n");
                Files.writeString(Path.of(base+"."+n+".c"),code);
                Files.writeString(Path.of(base+"."+n+".asm"),asm.toString());
                n++;
            }
            println("RETEST_EXPORTED "+n);
        } finally { dec.dispose(); }
    }
}
