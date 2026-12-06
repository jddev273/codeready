// Clean-code fixture: positive and negative cases per check.

/// <summary>Documented.</summary>
public class Documented {
    /// <summary>Fine.</summary>
    public int MethodOk() {
        return 1;
    }

    public int MethodBare() {
        return 2;
    }

    private int Hidden() {
        return 3;
    }
}

public class Bare {
    public int Thing() {
        return 1;
    }
}

/// <summary>Documented interface.</summary>
public interface IDocumented {
    int A { get; }
}

public interface IBare {
    int B { get; }
}

public class Params {
    public string WithFlag(bool verbose, string name = "x") {
        if (verbose) {
            return name;
        }
        return name;
    }

    public int ManyParams(int a, int b, int c, int d) {
        return a;
    }

    public int OkParams(int a, int b, int c) {
        return a;
    }
}

public class Comments {
    public int CommentedCode() {
        // x = 5;
        // just a note about things
        return 1;
    }

    public int Redundant() {
        // increment the counter
        int counter = 0;
        return counter;
    }
}

public class Length {
    public int ShortFn() {
        return 1;
    }
    public int LongWarnFn() {
        int v0 = 0;
        int v1 = 1;
        int v2 = 2;
        int v3 = 3;
        int v4 = 4;
        int v5 = 5;
        int v6 = 6;
        int v7 = 7;
        int v8 = 8;
        int v9 = 9;
        int v10 = 10;
        int v11 = 11;
        int v12 = 12;
        int v13 = 13;
        int v14 = 14;
        int v15 = 15;
        int v16 = 16;
        int v17 = 17;
        int v18 = 18;
        int v19 = 19;
        int v20 = 20;
        int v21 = 21;
        int v22 = 22;
    }
    public int LongFailFn() {
        int w0 = 0;
        int w1 = 1;
        int w2 = 2;
        int w3 = 3;
        int w4 = 4;
        int w5 = 5;
        int w6 = 6;
        int w7 = 7;
        int w8 = 8;
        int w9 = 9;
        int w10 = 10;
        int w11 = 11;
        int w12 = 12;
        int w13 = 13;
        int w14 = 14;
        int w15 = 15;
        int w16 = 16;
        int w17 = 17;
        int w18 = 18;
        int w19 = 19;
        int w20 = 20;
        int w21 = 21;
        int w22 = 22;
        int w23 = 23;
        int w24 = 24;
        int w25 = 25;
        int w26 = 26;
        int w27 = 27;
        int w28 = 28;
        int w29 = 29;
        int w30 = 30;
        int w31 = 31;
        int w32 = 32;
        int w33 = 33;
        int w34 = 34;
        int w35 = 35;
        int w36 = 36;
        int w37 = 37;
        int w38 = 38;
        int w39 = 39;
        int w40 = 40;
        int w41 = 41;
        int w42 = 42;
    }
}

public class Complex {
    public int ComplexNoComments(int a, int b) {
        int r = 0;
        if (a > 10 && b > 10) { r = 42; }
        if (a > 20 && b > 20) { r = 43; }
        if (a > 30 && b > 30) { r = 44; }
        if (a > 40 && b > 40) { r = 45; }
        if (a > 50 && b > 50) { r = 46; }
        if (a > 60 && b > 60) { r = 47; }
        if (a > 70 && b > 70) { r = 48; }
        if (a > 80 && b > 80) { r = 49; }
        return r;
    }

    // why: legacy protocol requires this exact branching
    public int ComplexExplained(int a, int b) {
        int r = 0;
        if (a > 10 && b > 10) { r = 42; }
        if (a > 20 && b > 20) { r = 43; }
        if (a > 30 && b > 30) { r = 44; }
        if (a > 40 && b > 40) { r = 45; }
        if (a > 50 && b > 50) { r = 46; }
        if (a > 60 && b > 60) { r = 47; }
        if (a > 70 && b > 70) { r = 48; }
        if (a > 80 && b > 80) { r = 49; }
        return r;
    }
}
